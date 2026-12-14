/** Records the default microphone as 16 kHz mono chunks for the on-device model; returns the release. */
export async function captureMicrophone(onAudio: (samples: Float32Array) => void): Promise<() => void> {
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true }
    });
  } catch (error) {
    throw new Error((error as Error).name === 'NotFoundError'
      ? 'No microphone is available. Connect one, or allow microphone access in Windows settings.'
      : 'Windows blocks microphone access for desktop apps. Allow it in Windows settings.');
  }
  const context = new AudioContext({ sampleRate: 16_000 });
  const source = context.createMediaStreamSource(stream);
  // shortcut: ScriptProcessorNode is deprecated; move to an AudioWorklet module if Chromium drops it.
  const processor = context.createScriptProcessor(2048, 1, 1);
  processor.onaudioprocess = event => onAudio(event.inputBuffer.getChannelData(0).slice());
  source.connect(processor);
  processor.connect(context.destination);
  return () => {
    processor.onaudioprocess = null;
    processor.disconnect();
    source.disconnect();
    for (const track of stream.getTracks()) track.stop();
    void context.close();
  };
}
