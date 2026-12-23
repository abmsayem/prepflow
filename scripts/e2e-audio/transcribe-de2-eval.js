(async function () {
  // decode the TTS wav and resample to 16 kHz mono
  const resp = await fetch("http://localhost:8935/dictation-de2.wav");
  const buf = await resp.arrayBuffer();
  const ctx = new (window.AudioContext || window.webkitAudioContext)();
  const decoded = await ctx.decodeAudioData(buf);
  const ch = decoded.getChannelData(0);
  const ratio = decoded.sampleRate / 16000;
  const len = Math.floor(ch.length / ratio);
  const samples = new Float32Array(len);
  for (let i = 0; i < len; i++) {
    const x = i * ratio;
    const i0 = Math.floor(x), i1 = Math.min(i0 + 1, ch.length - 1);
    samples[i] = ch[i0] + (ch[i1] - ch[i0]) * (x - i0);
  }
  await ctx.close();
  window.__tState = "transcribing";
  window.__tSamples = samples.length;
  const t0 = Date.now();
  try {
    const text = await PF.WasmWhisper.transcribe(samples, "de-DE");
    window.__tState = "done in " + ((Date.now() - t0) / 1000).toFixed(1) + "s";
    window.__tText = text;
    return "TRANSCRIPT: " + JSON.stringify(text);
  } catch (e) {
    window.__tState = "error: " + (e.message || e).toString().slice(0, 200);
    return window.__tState;
  }
})()
