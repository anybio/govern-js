// The call page: one button starts and ends a call through Deepgram's Voice
// Agent API to the governed think endpoint. The local server
// (scripts/call-page.ts) gives the page the Settings for the call, then a
// short-lived token; the platform API key never reaches the page. The token
// is asked for only once the microphone is open, and used at once, so a slow
// answer to the browser's permission prompt cannot outlast it. When the call
// ends, the page tells the service how it closed (through the local server),
// and the service records the conversation's end.
//
// Synthetic patients only: the page shows everything that is said.

import { VoiceMeter, closeStage, voiced } from "/close-stage.js";

const LATENCY_FIELDS = [
  "total_latency",
  "ttt_text_latency",
  "tts_latency",
  "ttt_token_latency",
  "ttt_tool_latency",
  "ttt_thinking_latency",
  "stt_latency",
];
const FRAME_MS = 20;

const button = document.getElementById("call");
const statusLine = document.getElementById("status");
const transcript = document.getElementById("transcript");
const latencyBody = document.getElementById("latency");

let call = null;

button.addEventListener("click", () => {
  if (call) call.end("You ended the call.");
  else start();
});

async function start() {
  button.disabled = true;
  try {
    setStatus("Asking the local server for the settings...");
    const setup = await post("/api/call");
    transcript.replaceChildren();
    latencyBody.replaceChildren();
    call = new Call(setup);
    setStatus("Opening the microphone...");
    await call.openAudio();
    // The token lives 30 seconds: ask for it only now, and open the socket with it at once.
    setStatus("Connecting...");
    call.connect(await post("/api/token"));
    button.textContent = "End call";
  } catch (error) {
    call?.end(error.message);
    call = null;
    setStatus(error.message);
    button.textContent = "Start call";
  } finally {
    button.disabled = false;
  }
}

async function post(path) {
  const response = await fetch(path, { method: "POST", headers: { "x-call-page": "1" } });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || `The local server answered ${response.status}.`);
  return body;
}

class Call {
  constructor(setup) {
    this.conversationId = setup.conversationId;
    this.settings = setup.settings;
    this.inputRate = setup.settings.audio.input.sample_rate;
    this.outputRate = setup.settings.audio.output.sample_rate || this.inputRate;
    this.sources = new Set();
    this.playhead = 0;
    // A byte of agent audio left over from a frame of odd length, joined to the next frame.
    this.carry = null;
    this.turns = [];
    this.turn = this.newTurn(); // turn 0: the greeting
    // The page's own level detector: the patient's voice, measured around the platform's start of speech.
    this.voice = new VoiceMeter();
    this.capturing = false;
    this.endAfterAudio = null;
    this.ended = false;
  }

  async openAudio() {
    // The audio context at the Settings rate, where the browser can capture at it; otherwise the
    // worklet resamples from the context's own rate.
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    try {
      this.context = new AudioContext({ sampleRate: this.inputRate });
      this.source = this.context.createMediaStreamSource(this.stream);
    } catch {
      await this.context?.close();
      this.context = new AudioContext();
      this.source = this.context.createMediaStreamSource(this.stream);
    }
    await this.context.audioWorklet.addModule("/capture-worklet.js");
    this.capture = new AudioWorkletNode(this.context, "pcm-capture", {
      processorOptions: { targetRate: this.inputRate, frameMs: FRAME_MS },
    });
    // A silent path to the output keeps the worklet running in every browser.
    const mute = this.context.createGain();
    mute.gain.value = 0;
    this.source.connect(this.capture).connect(mute).connect(this.context.destination);
    this.capture.port.onmessage = (event) => {
      // Every frame, before the platform's start of speech too: a cough is a moment, a sentence is not.
      this.voice.frame(FRAME_MS, voiced(event.data));
      // Audio goes only after SettingsApplied, as the platform's message flow asks.
      if (this.capturing && this.socket?.readyState === WebSocket.OPEN) this.socket.send(event.data);
    };
  }

  connect(token) {
    if (this.ended) return;
    this.socket = new WebSocket(token.agentUrl, token.protocols);
    this.socket.binaryType = "arraybuffer";
    this.socket.onmessage = (event) => {
      if (typeof event.data === "string") this.onMessage(event.data);
      else this.play(event.data);
    };
    this.socket.onclose = (event) => {
      if (this.ended) return;
      // Anything but a normal close from the platform's side is a lost session.
      const failure = event.code === 1000 ? {} : { close: "error", code: `ws_${event.code}` };
      this.end(`The platform closed the connection (${event.code}${event.reason ? ` ${event.reason}` : ""}).`, failure);
    };
    this.socket.onerror = () => console.warn("websocket error");
  }

  onMessage(text) {
    let message;
    try {
      message = JSON.parse(text);
    } catch {
      console.warn("a frame that is not JSON", text.length);
      return;
    }
    console.debug(new Date().toISOString(), message);
    switch (message.type) {
      case "Welcome":
        this.send(this.settings);
        setStatus("Connected. Applying settings...");
        break;
      case "SettingsApplied":
        this.applied = true;
        this.capturing = true;
        setStatus("On the call. Speak as a synthetic patient.");
        break;
      case "ConversationText":
        addLine(message.role === "user" ? "Patient" : "Agent", message.content);
        // The patient's words, transcribed: a cough or a noise starts a turn but says nothing.
        if (message.role === "user") this.turn.patientSpoke = true;
        else this.turn.agentSpoke = true;
        break;
      case "UserStartedSpeaking":
        // Barge-in: stop the agent's audio at once.
        this.stopPlayback();
        if (this.turn.agentSpoke || this.turn.audioDone) {
          this.turn = this.newTurn();
          this.voice.newTurn();
        }
        this.turn.patientStarted = true;
        this.voice.started();
        break;
      case "EndOfTurn":
        // The patient's turn is confirmed: their voice is measured up to here (one that lands just after a new start of speech is taken for the turn before).
        this.voice.ended();
        break;
      case "LatencyReport":
        // Each report carries one field. Gather them on the turn under way.
        for (const field of LATENCY_FIELDS) {
          const value = Number(message[field]);
          if (message[field] !== undefined && message[field] !== null && Number.isFinite(value)) this.turn.latency[field] = value;
        }
        this.render(this.turn);
        break;
      case "AgentAudioDone":
        this.turn.audioDone = true;
        this.readSession(this.turn);
        if (this.endAfterAudio) this.endWhenPlayed(this.endAfterAudio);
        break;
      case "FunctionCallRequest":
        for (const fn of message.functions || []) {
          if (!fn.client_side) continue;
          const content = fn.name === "end_call" ? "The client ends the call after the agent's audio." : JSON.stringify({ error: "unknown function" });
          this.send({ type: "FunctionCallResponse", id: fn.id, name: fn.name, content });
          if (fn.name === "end_call") this.endAfterAudio = "The agent ended the call (end_call).";
        }
        break;
      case "Warning":
        addLine("Warning", `${message.code}: ${message.description}`);
        break;
      case "Error":
        addLine("Error", `${message.code}: ${message.description}`);
        this.end(`The platform sent an Error: ${message.code}.`, { close: "error", code: message.code });
        break;
      default:
        break;
    }
  }

  async readSession(turn) {
    if (turn.index === 0) return; // the greeting: the service has not been called yet
    try {
      const response = await fetch(`/api/session/${encodeURIComponent(this.conversationId)}`, { headers: { "x-call-page": "1" } });
      if (!response.ok) return;
      const view = await response.json();
      if (view.lastDecision) {
        turn.path = view.lastDecision.path;
        turn.serviceTotal = view.lastDecision.latencyMs?.total ?? null;
        this.render(turn);
      }
      if (view.ended) {
        this.endWhenPlayed(
          view.endedBy === "paused"
            ? "The service ended the session: automation is paused for this patient."
            : "The service ended the session: the patient was routed to a person.",
        );
      }
    } catch (error) {
      console.warn("session read failed", error);
    }
  }

  play(buffer) {
    if (!this.context) return;
    // linear16 samples are two bytes. A frame of odd length keeps its last
    // byte for the next frame, so no sample is split or shifted.
    let bytes = new Uint8Array(buffer);
    if (this.carry !== null) {
      const joined = new Uint8Array(bytes.length + 1);
      joined[0] = this.carry;
      joined.set(bytes, 1);
      bytes = joined;
      this.carry = null;
    }
    if (bytes.length % 2 === 1) {
      this.carry = bytes[bytes.length - 1];
      bytes = bytes.subarray(0, bytes.length - 1);
    }
    if (bytes.length === 0) return;
    const samples = new Int16Array(bytes.slice().buffer);
    const audio = this.context.createBuffer(1, samples.length, this.outputRate);
    const channel = audio.getChannelData(0);
    for (let i = 0; i < samples.length; i++) channel[i] = samples[i] / 0x8000;
    const source = this.context.createBufferSource();
    source.buffer = audio;
    source.connect(this.context.destination);
    const at = Math.max(this.context.currentTime, this.playhead);
    source.start(at);
    this.playhead = at + audio.duration;
    this.sources.add(source);
    source.onended = () => this.sources.delete(source);
  }

  stopPlayback() {
    for (const source of this.sources) source.stop();
    this.sources.clear();
    this.carry = null;
    this.playhead = this.context ? this.context.currentTime : 0;
  }

  endWhenPlayed(reason) {
    const remaining = this.context ? Math.max(0, this.playhead - this.context.currentTime) : 0;
    setTimeout(() => this.end(reason), remaining * 1000 + 300);
  }

  send(message) {
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(message));
  }

  newTurn() {
    const turn = { index: this.turns.length, latency: {}, patientStarted: false, patientSpoke: false, agentSpoke: false, audioDone: false, path: null, serviceTotal: null, row: null };
    this.turns.push(turn);
    return turn;
  }

  render(turn) {
    if (!turn.row) {
      turn.row = document.createElement("tr");
      latencyBody.append(turn.row);
    }
    const cell = (value) => {
      const td = document.createElement("td");
      td.textContent = value;
      return td;
    };
    const seconds = (field) => (turn.latency[field] === undefined ? "-" : turn.latency[field].toFixed(3));
    turn.row.replaceChildren(
      cell(turn.index === 0 ? "greeting" : String(turn.index)),
      cell(turn.path ?? "-"),
      ...LATENCY_FIELDS.map((field) => cell(seconds(field))),
      cell(turn.serviceTotal === null ? "-" : String(turn.serviceTotal)),
    );
  }

  /**
   * Where the call stands as it closes: the agent's reply still playing or
   * arriving, the patient's turn waiting for a reply, or neither (after the
   * agent's last reply: its goodbye, when the call closes there).
   */
  stage() {
    const remainingS = this.context ? Math.max(0, this.playhead - this.context.currentTime) : 0;
    return closeStage({ remainingS, turn: { ...this.turn, voicedS: this.voice.voicedS } });
  }

  /** Tells the service, through the local server, how the call closed: codes only. The service records the end once. */
  async reportClose(failure) {
    const code = typeof failure.code === "string" && /^[A-Za-z0-9_.:-]{1,64}$/.test(failure.code) ? failure.code : null;
    const report = { close: failure.close === "error" ? "error" : "normal", stage: this.stage(), code: failure.close === "error" ? code : null };
    try {
      const response = await fetch(`/api/session/${encodeURIComponent(this.conversationId)}/close`, {
        method: "POST",
        headers: { "x-call-page": "1", "content-type": "application/json" },
        body: JSON.stringify(report),
        keepalive: true,
      });
      if (!response.ok) return null;
      return await response.json();
    } catch (error) {
      console.warn("close report failed", error);
      return null;
    }
  }

  end(reason, failure = {}) {
    if (this.ended) return;
    this.ended = true;
    // Read before the audio is stopped: where the call stood when it closed.
    const closing = this.applied ? this.reportClose(failure) : null;
    this.capturing = false;
    // The agent API has no end-of-session message: a normal close ends the session.
    if (this.socket && this.socket.readyState <= WebSocket.OPEN) this.socket.close(1000, "call ended");
    this.stopPlayback();
    for (const track of this.stream?.getTracks() ?? []) track.stop();
    this.context?.close();
    if (call === this) call = null;
    button.textContent = "Start call";
    setStatus(reason);
    closing?.then((end) => {
      // A new call has the status line now.
      if (call !== null) return;
      if (end?.endReason) setStatus(`${reason} The service recorded the end: ${end.endReason}.`);
      else if (end?.endStatus) setStatus(`${reason} The end was not recorded (${end.endStatus}).`);
    });
  }
}

function addLine(role, text) {
  const item = document.createElement("li");
  const who = document.createElement("span");
  who.className = "role";
  who.textContent = role;
  item.append(who, document.createTextNode(text));
  transcript.append(item);
}

function setStatus(text) {
  statusLine.textContent = text;
}
