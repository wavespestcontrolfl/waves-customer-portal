/** The edit of a social clip, on PostgreSQL and with a real render where ffmpeg is installed. Storage and the listen are fakes. */
const { randomUUID } = require('crypto');
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const mockStorage = new Map();
const mockHear = jest.fn();
const mockRefuse = jest.fn();
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/llm/gemini-transcribe', () => ({ transcribeGeminiClip: mockHear }));
jest.mock('../services/service-report/recap-transcode', () => {
  const { promises } = jest.requireActual('fs');
  return {
    ...jest.requireActual('../services/service-report/recap-transcode'),
    downloadTo: async (key, file) => promises.writeFile(file, mockStorage.get(key)),
    uploadFrom: async (key, file) => { mockRefuse(key); mockStorage.set(key, await promises.readFile(file)); },
    deleteObject: async (key) => { mockStorage.delete(key); },
  };
});

// CI's DB-gated step selects suites by this exact line (.github/workflows/tests.yml).
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
const hasFfmpeg = !spawnSync('ffmpeg', ['-version']).error;

postgres('the edit of a social clip', () => {
  const db = require('../models/db');
  const { runEdits } = require('../services/social-videos/edit');
  const heard = (words) => ({ status: 'completed', text: words.map((w) => w.text).join(' '), timedWords: words });
  const TALK = heard([{ text: 'A', start: 0.5, end: 0.8 }, { text: 'nest.', start: 0.9, end: 1.2 }, { text: 'Gone.', start: 2.6, end: 3 }]);
  const minutesAgo = (n) => new Date(Date.now() - n * 60000);
  let id;
  const clip = async (over = {}) => {
    id = randomUUID();
    mockStorage.set(`clips/${id}.mov`, Buffer.from('not a video'));
    await db('social_videos').insert({ id, scheduled_service_id: randomUUID(), clip_key: `clips/${id}.mov`, content_type: 'video/quicktime', ...over });
  };
  const row = () => db('social_videos').where({ id }).first();

  beforeEach(async () => {
    process.env.GATE_SOCIAL_VIDEOS = 'true';
    mockStorage.clear();
    mockRefuse.mockReset();
    mockHear.mockReset().mockResolvedValue(TALK);
    await db('social_videos').del();
  });
  afterAll(async () => {
    delete process.env.GATE_SOCIAL_VIDEOS;
    await db('social_videos').del();
    await db.destroy();
  });

  it('makes nothing and hears nothing with the gate off', async () => {
    delete process.env.GATE_SOCIAL_VIDEOS;
    await clip();
    await runEdits();
    expect((await row()).status).toBe('queued');
    expect(mockHear).not.toHaveBeenCalled();
  });

  it('says a clip that cannot be read was not made, and hears nothing', async () => {
    await clip();
    await runEdits();
    expect(await row()).toMatchObject({ status: 'failed', attempts: 1, problems: [{ text: 'The video could not be made' }] });
    expect(mockHear).not.toHaveBeenCalled();
  });

  it('takes up an edit whose server died, once, and leaves one still running alone', async () => {
    await clip({ status: 'editing', attempts: 1 });
    await runEdits();
    expect(await row()).toMatchObject({ status: 'editing', attempts: 1 });
    await db('social_videos').where({ id }).update({ updated_at: minutesAgo(20) });
    await runEdits();
    expect(await row()).toMatchObject({ status: 'failed', attempts: 2 });
    await db('social_videos').where({ id }).update({ status: 'editing', updated_at: minutesAgo(20), problems: '[]' });
    await runEdits();
    expect(await row()).toMatchObject({ status: 'failed', attempts: 2, problems: [{ text: 'The video could not be made' }] });
  });

  it('edits a clip that arrives while another run is ending', async () => {
    const first = runEdits();
    await clip();
    await Promise.all([first, runEdits()]);
    expect((await row()).status).toBe('failed');
  });

  (hasFfmpeg ? describe : describe.skip)('with a real render', () => {
    let film;
    beforeAll(() => {
      const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'social-film-')), 'film.mov');
      const made = spawnSync('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'testsrc2=size=360x480:rate=24:duration=4', '-f', 'lavfi', '-i', 'sine=duration=4',
        '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', '-metadata', 'location=+27.4-082.5/', file]);
      if (made.status) throw new Error(String(made.stderr));
      film = fs.readFileSync(file);
      fs.rmSync(path.dirname(file), { recursive: true });
    });
    const filmed = async () => { await clip(); mockStorage.set(`clips/${id}.mov`, film); };

    it('holds a tall video without the pause or the place it was filmed', async () => {
      await filmed();
      await runEdits();
      const done = await row();
      expect(done).toMatchObject({ status: 'held', seconds: '1.58', problems: [{ text: 'Not checked for private details' }] });
      expect(done.words.map((word) => word.text)).toEqual(['A', 'nest.', 'Gone.']);
      const video = path.join(os.tmpdir(), `${id}.mp4`);
      fs.writeFileSync(video, mockStorage.get(done.video_key));
      const facts = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_name,width,height:format=duration:format_tags', '-of', 'json', video]);
      fs.rmSync(video);
      const { streams, format } = JSON.parse(facts.stdout);
      expect(streams).toEqual([expect.objectContaining({ codec_name: 'h264', width: 1080, height: 1920 }), expect.objectContaining({ codec_name: 'aac' })]);
      expect(Number(format.duration)).toBeCloseTo(1.58, 0);
      expect(JSON.stringify(format.tags)).not.toContain('27.4');
      expect([done.cut_key, done.poster_key].every((key) => mockStorage.has(key))).toBe(true);
    });

    it('takes back what it stored when the storage refuses the next file', async () => {
      await filmed();
      mockRefuse.mockImplementation((key) => { if (key.endsWith('.jpg')) throw new Error('storage is down'); });
      await runEdits();
      expect(await row()).toMatchObject({ status: 'failed', cut_key: null, video_key: null });
      expect([...mockStorage.keys()]).toEqual([`clips/${id}.mov`]);
    });

    it('makes a video of one short word', async () => {
      await filmed();
      mockHear.mockResolvedValue(heard([{ text: 'Gone.', start: 1, end: 1.1 }]));
      await runEdits();
      expect((await row()).status).toBe('held');
    });

    it('says when nobody talks', async () => {
      await filmed();
      mockHear.mockResolvedValue(heard([]));
      await runEdits();
      expect(await row()).toMatchObject({ status: 'failed', problems: [{ text: 'Nobody talks in this clip' }] });
    });

    it('keeps nothing of a clip taken off while it was being edited', async () => {
      await filmed();
      mockHear.mockImplementation(async () => { await db('social_videos').where({ id }).del(); return TALK; });
      await runEdits();
      expect([...mockStorage.keys()]).toEqual([`clips/${id}.mov`]);
    });
  });
});
