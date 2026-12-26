/** The cut that makes a customer's clip safe to pay for, with a real ffmpeg where one is installed. */
const { execFileSync, spawnSync } = require('node:child_process');
const { cappedWav, canRead, MAX_SECONDS } = require('../services/ask-voice-clip');

const withFfmpeg = spawnSync('ffmpeg', ['-version']).error ? test.skip : test;
const audio = (seconds, container = 'webm') => execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', `sine=frequency=300:duration=${seconds}`,
  ...(container === 'mp4' ? ['-c:a', 'aac', '-movflags', 'frag_keyframe+empty_moov'] : ['-c:a', 'libopus', '-b:a', '6k']), '-f', container, 'pipe:1']);

test('reads what browsers record and nothing else', () => {
  expect(['audio/webm', 'audio/mp4', 'audio/ogg'].every(canRead)).toBe(true);
  expect(['application/x-mpegurl', 'video/mp4', ''].some(canRead)).toBe(false);
});

withFfmpeg('a long clip in a small file is cut to 30 seconds', async () => {
  const long = audio(90);
  expect(long.length).toBeLessThan(2 * 1024 * 1024);
  const { wav, seconds } = await cappedWav(long, 'audio/webm');
  expect(MAX_SECONDS).toBe(30);
  expect(seconds).toBeCloseTo(30, 1);
  expect(wav.length).toBeLessThanOrEqual(30 * 16000 * 2 + 44);
}, 30000);

withFfmpeg('a short clip keeps its real length, from Safari too', async () => {
  expect((await cappedWav(audio(2, 'mp4'), 'audio/mp4')).seconds).toBeCloseTo(2, 0);
});

withFfmpeg('a playlist or an empty file is refused', async () => {
  await expect(cappedWav(Buffer.from('#EXTM3U\n#EXTINF:10,\nfile:///etc/hostname\n'), 'audio/webm')).rejects.toThrow();
  await expect(cappedWav(Buffer.alloc(0), 'audio/webm')).rejects.toThrow();
});
