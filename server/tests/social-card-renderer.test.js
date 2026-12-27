const Renderer = require('../services/social-card-renderer');

describe('social card renderer', () => {
  test('renders a brand blog-share card from a post title + excerpt', () => {
    const svg = Renderer.renderSocialCardSvg({
      variant: 'blog',
      title: 'Sand Fleas in Southwest Florida: What is Actually Biting You',
      excerpt: 'Those itchy welts after the beach usually are not sand fleas at all — here is what is really biting.',
      cta: 'Read the full guide',
    });

    expect(svg).toContain('FROM THE WAVES BLOG');
    expect(svg).toContain('Sand'); // title word survives wrapping
    expect(svg).toContain('really'); // excerpt word survives wrapping
    expect(svg).toContain('READ THE FULL GUIDE'); // uppercase brand CTA
    expect(svg).toContain('#009CDE');
    expect(svg).not.toMatch(/#007f83/i);
  });

  test('sizes the card per platform (square for IG/FB, 4:3 for GBP)', () => {
    const square = Renderer.renderSocialCardSvg({ variant: 'blog', title: 'x', platform: 'instagram' });
    expect(square).toContain('width="1080"');
    expect(square).toContain('height="1080"');

    const gbp = Renderer.renderSocialCardSvg({ variant: 'blog', title: 'x', platform: 'gbp' });
    expect(gbp).toContain('width="1200"');
    expect(gbp).toContain('height="900"');

    expect(Renderer.PLATFORM_SIZES.gbp).toEqual({ w: 1200, h: 900 });
  });

  test('renders optimized JPEG base64 for platform uploads', async () => {
    const base64 = await Renderer.renderSocialCardJpegBase64({
      variant: 'blog',
      title: 'Mosquito surge after afternoon storms',
      excerpt: 'Standing water and dense shade can push mosquito pressure up quickly.',
      cta: 'Learn more',
    });

    expect(base64.length).toBeGreaterThan(1000);
    expect(base64).toMatch(/^[A-Za-z0-9+/=]+$/);
  });
});
