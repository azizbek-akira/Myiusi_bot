// IUSI WebApp — Qishki qor effekti (alohida modul)
// O'chirish uchun ushbu faylni o'chirish kifoya — asosiy tizimga ta'sir qilmaydi.
(function () {
  if (window.__iusiSnowLoaded) return;
  window.__iusiSnowLoaded = true;

  const canvas = document.createElement('canvas');
  canvas.id = 'iusi-snow-canvas';
  canvas.style.cssText = 'position:fixed;inset:0;width:100%;height:100%;pointer-events:none;z-index:9999;';
  document.body.appendChild(canvas);

  const ctx = canvas.getContext('2d');
  let W = (canvas.width = window.innerWidth);
  let H = (canvas.height = window.innerHeight);

  window.addEventListener('resize', () => {
    W = canvas.width = window.innerWidth;
    H = canvas.height = window.innerHeight;
  });

  const TARGET_SELECTOR = 'button, .tab, .fbtn, .shift-btn, .day-btn, .btn';
  const caps = new Map(); // element -> { level: 0..5 }
  const flakes = [];
  const fallingCaps = [];

  const MAX_FLAKES = 42;
  for (let i = 0; i < MAX_FLAKES; i++) {
    flakes.push(createFlake(Math.random() * H));
  }

  function createFlake(yStart = -10) {
    return {
      x: Math.random() * W,
      y: yStart,
      r: 1.4 + Math.random() * 2.4,
      vy: 0.45 + Math.random() * 0.75,
      vx: -0.25 + Math.random() * 0.5,
      alpha: 0.45 + Math.random() * 0.45,
      sway: Math.random() * Math.PI * 2
    };
  }

  function getTargets() {
    const list = [];
    document.querySelectorAll(TARGET_SELECTOR).forEach(el => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 16 && rect.height > 12 && rect.bottom > 0 && rect.top < H) {
        list.push({ el, rect });
      }
    });
    return list;
  }

  function shedAllSnow() {
    const targets = getTargets();
    targets.forEach(({ el, rect }) => {
      const cap = caps.get(el);
      if (!cap || cap.level <= 0.2) return;
      const count = Math.min(14, Math.ceil(cap.level * 3));
      for (let i = 0; i < count; i++) {
        fallingCaps.push({
          x: rect.left + Math.random() * rect.width,
          y: rect.top + Math.random() * 2,
          r: 1.5 + Math.random() * 2,
          vx: -1.2 + Math.random() * 2.4,
          vy: 1.2 + Math.random() * 2.2,
          alpha: 0.85
        });
      }
      cap.level = 0;
    });
  }

  // Boshqa oynaga / tabga o'tganda yig'ilgan qorlar to'kilib tushadi
  document.addEventListener('click', (e) => {
    if (e.target && e.target.closest(TARGET_SELECTOR)) {
      shedAllSnow();
    }
  }, true);

  let frameCount = 0;
  let cachedTargets = [];

  function tick() {
    ctx.clearRect(0, 0, W, H);
    frameCount++;
    if (frameCount % 15 === 1) {
      cachedTargets = getTargets();
    }

    // Tugmalar ustida yig'ilgan qor qatlamini chizish
    cachedTargets.forEach(({ el, rect }) => {
      const cap = caps.get(el);
      if (cap && cap.level > 0.15) {
        const h = Math.min(4.5, cap.level);
        ctx.save();
        ctx.fillStyle = 'rgba(255, 255, 255, 0.88)';
        ctx.beginPath();
        ctx.roundRect(rect.left + 3, rect.top - h * 0.45, Math.max(0, rect.width - 6), h, 3);
        ctx.fill();
        ctx.restore();
      }
    });

    // Yog'ayotgan qor parchalari
    for (let i = 0; i < flakes.length; i++) {
      const f = flakes[i];
      f.sway += 0.02;
      f.x += f.vx + Math.sin(f.sway) * 0.25;
      f.y += f.vy;

      // Tugma ustiga tushishini tekshirish
      let landed = false;
      for (let j = 0; j < cachedTargets.length; j++) {
        const { el, rect } = cachedTargets[j];
        if (f.x >= rect.left + 2 && f.x <= rect.right - 2 && f.y >= rect.top - 2 && f.y <= rect.top + 3) {
          const cap = caps.get(el) || { level: 0 };
          if (cap.level < 4.5) cap.level += 0.14;
          caps.set(el, cap);
          landed = true;
          break;
        }
      }

      if (landed || f.y > H + 10) {
        flakes[i] = createFlake(-8);
        continue;
      }
      if (f.x < -10) f.x = W + 8;
      if (f.x > W + 10) f.x = -8;

      ctx.fillStyle = `rgba(255, 255, 255, ${f.alpha})`;
      ctx.beginPath();
      ctx.arc(f.x, f.y, f.r, 0, Math.PI * 2);
      ctx.fill();
    }

    // To'kilayotgan qor zarralari
    for (let i = fallingCaps.length - 1; i >= 0; i--) {
      const p = fallingCaps[i];
      p.x += p.vx;
      p.y += p.vy;
      p.vy += 0.08;
      p.alpha -= 0.018;
      if (p.alpha <= 0 || p.y > H + 10) {
        fallingCaps.splice(i, 1);
        continue;
      }
      ctx.fillStyle = `rgba(255, 255, 255, ${p.alpha})`;
      ctx.beginPath();
      ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
      ctx.fill();
    }

    requestAnimationFrame(tick);
  }

  requestAnimationFrame(tick);
})();
