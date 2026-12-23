(() => {
  'use strict';

  window.mountVoice = function mountVoice({shift, fallback}) {
    const byId = id => document.getElementById(id);
    const button = byId('listen');
    const reader = byId('reader');
    const voice = shift.voice;
    const valid = shift.finished && voice?.started === shift.started &&
      typeof voice?.text === 'string' && /^data:audio\/(mpeg|wav);base64,/.test(voice.audio);
    const canSpeak = Boolean(window.speechSynthesis && window.SpeechSynthesisUtterance);
    let active;

    function stop() {
      const previous = active;
      active = undefined;
      previous?.cancel();
      button.setAttribute('aria-pressed', 'false');
      byId('listen-label').textContent = 'Listen to brief';
    }

    function update() {
      stop();
      const recorded = valid && !reader.value.trim();
      byId('script').textContent = recorded ? voice.text : fallback();
      button.disabled = !recorded && !canSpeak;
      if (button.disabled) byId('listen-label').textContent = 'Audio unavailable';
      button.title = recorded ? 'AI narration of this report' : 'Use your device voice';
      return recorded;
    }

    function speak() {
      if (!canSpeak) {
        stop();
        byId('listen-label').textContent = 'Audio unavailable';
        return;
      }
      const engine = window.speechSynthesis;
      const utterance = new SpeechSynthesisUtterance(byId('script').textContent);
      const voices = engine.getVoices().filter(v => v.lang.startsWith('en'));
      const natural = voices.find(v => /premium|enhanced|natural|neural/i.test(v.name));
      if (natural) utterance.voice = natural;
      utterance.lang = natural?.lang ?? 'en-US';
      const current = {cancel: () => engine.cancel()};
      active = current;
      utterance.onend = utterance.onerror = () => { if (active === current) stop(); };
      try { engine.speak(utterance); } catch { stop(); }
    }

    button.onclick = () => {
      if (active) return stop();
      const recorded = update();
      button.setAttribute('aria-pressed', 'true');
      byId('listen-label').textContent = 'Stop listening';
      if (!recorded) return speak();
      const player = new Audio(voice.audio);
      const current = {cancel: () => player.pause()};
      active = current;
      player.onended = () => { if (active === current) stop(); };
      player.play().catch(() => { if (active === current) speak(); });
    };
    reader.oninput = update;
    window.onpagehide = stop;
    update();
  };
})();
