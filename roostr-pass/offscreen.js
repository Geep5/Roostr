// The chime (background.js asks for it): a service worker can't play sound, an offscreen page can.
// Two soft rising tones, made here - no sound file.

chrome.runtime.onMessage.addListener((message) => {
  if (message?.type !== "chime") return;
  const audio = new AudioContext();
  [660, 880].forEach((freq, i) => {
    const start = audio.currentTime + i * 0.18;
    const tone = audio.createOscillator();
    const gain = audio.createGain();
    tone.type = "sine";
    tone.frequency.value = freq;
    gain.gain.setValueAtTime(0, start);
    gain.gain.linearRampToValueAtTime(0.25, start + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.001, start + 0.35);
    tone.connect(gain).connect(audio.destination);
    tone.start(start);
    tone.stop(start + 0.4);
  });
  setTimeout(() => void audio.close(), 1000);
});
