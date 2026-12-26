// A small random Zdog animation for each post. The post's file name is the seed,
// so every post gets its own scene and keeps it between visits.
(() => {
  const canvas = document.querySelector(".post-zdog");
  if (!canvas || !window.Zdog) return;

  let seed = 2166136261;
  for (const char of canvas.dataset.seed) seed = Math.imul(seed ^ char.charCodeAt(0), 16777619);
  const random = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const pick = (list) => list[Math.floor(random() * list.length)];
  const { TAU } = Zdog;

  const palette = pick([
    ["#91d5ff", "#4a90b8", "#e6f7ff", "#ffb86b"],
    ["#91d5ff", "#3f7fa3", "#c3a6ff", "#ff9ec7"],
    ["#91d5ff", "#4a90b8", "#8be8b4", "#f5e08a"],
  ]);

  const illo = new Zdog.Illustration({ element: canvas, resize: false });

  const shapes = {
    box: (o) => new Zdog.Box({ ...o, width: 20, height: 20, depth: 20, stroke: false, leftFace: palette[1], rightFace: palette[1], bottomFace: palette[1], topFace: palette[2] }),
    cone: (o) => new Zdog.Cone({ ...o, diameter: 22, length: 24, stroke: false, backface: palette[1] }),
    cylinder: (o) => new Zdog.Cylinder({ ...o, diameter: 18, length: 20, stroke: false, frontFace: palette[2], backface: palette[1] }),
    ball: (o) => new Zdog.Shape({ ...o, stroke: 22 }),
    hexagon: (o) => new Zdog.Polygon({ ...o, sides: 6, radius: 12, stroke: 5, fill: true }),
    ring: (o) => new Zdog.Ellipse({ ...o, diameter: 22, stroke: 6 }),
  };
  const arrangements = {
    circle: (i, n) => ({ x: Math.cos((i / n) * TAU) * 50, z: Math.sin((i / n) * TAU) * 50 }),
    helix: (i, n) => ({ x: Math.cos((i / n) * TAU) * 38, y: (i / (n - 1) - 0.5) * 84, z: Math.sin((i / n) * TAU) * 38 }),
    row: (i, n) => ({ x: (i - (n - 1) / 2) * 27 }),
    grid: (i) => ({ x: ((i % 3) - 1) * 34, z: (Math.floor(i / 3) - 0.5) * 34 }),
    scatter: () => ({ x: (random() - 0.5) * 120, y: (random() - 0.5) * 60, z: (random() - 0.5) * 80 }),
  };

  const shape = pick(Object.keys(shapes));
  const arrangement = pick(Object.keys(arrangements));
  const count = arrangement === "grid" ? 6 : 5 + Math.floor(random() * 2);
  const spin = (random() < 0.5 ? -1 : 1) * (0.5 + random() * 0.4);
  const bob = 4 + random() * 6;

  const items = Array.from({ length: count }, (_, i) => {
    const home = { x: 0, y: 0, z: 0, ...arrangements[arrangement](i, count) };
    const anchor = new Zdog.Anchor({ addTo: illo, translate: home });
    shapes[shape]({ addTo: anchor, color: [palette[0], palette[3]][i % 2] });
    return { anchor, home, turn: random() * TAU };
  });

  const draw = (seconds) => {
    illo.rotate.x = -0.45;
    illo.rotate.y = 0.4 + seconds * spin;
    items.forEach(({ anchor, home, turn }, i) => {
      anchor.translate.y = home.y + Math.sin(seconds * 2 + (i / count) * TAU) * bob;
      anchor.rotate.x = turn + seconds * 0.7;
      anchor.rotate.y = turn + seconds * 0.5;
    });
    illo.updateRenderGraph();
  };

  // Hidden tabs already pause requestAnimationFrame. This also stops drawing once scrolled away.
  let frame = 0;
  const tick = (ms) => {
    draw(ms / 1000);
    frame = requestAnimationFrame(tick);
  };
  draw(0);
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  new IntersectionObserver(([entry]) => {
    cancelAnimationFrame(frame);
    if (entry.isIntersecting) frame = requestAnimationFrame(tick);
  }).observe(canvas);
})();
