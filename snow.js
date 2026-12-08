// IUSI WebApp — Qishki qor effekti (to'lqinli qor uyumlari + kristall qorlar, 60fps)
// O'chirish uchun ushbu faylni o'chirish kifoya — asosiy tizimga ta'sir qilmaydi.
(function () {
  if (window.__iusiSnowLoaded) return;
  window.__iusiSnowLoaded = true;

  // 1. Tugma va kartalar tepasida to'lqinli qor qatlami (sof CSS — nol qotish, scroll bilan 100% sinxron)
  const snowWaveSvg = encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 12" preserveAspectRatio="none">' +
    '<path d="M0,12 L0,6 Q15,0 30,6 T60,6 T90,6 T120,6 L120,12 Z" fill="rgba(255,255,255,0.92)"/>' +
    '</svg>'
  );
  const style = document.createElement('style');
  style.textContent = `
    .search-wrap, .card, .room-card, .shift-btn.active, .tab.active {
      position: relative;
    }
    .search-wrap::before, .card::before, .shift-btn.active::before {
      content: "";
      position: absolute;
      top: -6px; left: 8px; right: 8px; height: 8px;
      background: url("data:image/svg+xml,${snowWaveSvg}") repeat-x center bottom / 72px 8px;
      pointer-events: none;
      z-index: 2;
      opacity: 0.95;
    }
  `;
  document.head.appendChild(style);

  // 2. Yog'ayotgan kristall va mayin qor parchalari (engil canvas)
  const canvas = document.createElement('canvas');
  canvas.id = 'iusi-snow-canvas';
  canvas.style.cssText = 'position:fixed;inset:0;width:100%;height:100%;pointer-events:none;z-index:9999;';
  document.body.appendChild(canvas);

  const ctx = canvas.getContext('2d', { alpha: true });
  let W = (canvas.width = window.innerWidth);
  let H = (canvas.height = window.innerHeight);

  window.addEventListener('resize', () => {
    W = canvas.width = window.innerWidth;
    H = canvas.height = window.innerHeight;
  }, { passive: true });

  const flakes = [];
  const bursts = [];
  const MAX_FLAKES = 24;

  for (let i = 0; i < MAX_FLAKES; i++) {
    flakes.push(createFlake(Math.random() * H, i % 4 === 0));
  }

  function createFlake(yStart = -12, isCrystal = false) {
    return {
      x: Math.random() * W,
      y: yStart,
      r: isCrystal ? 3.5 + Math.random() * 2.5 : 1.4 + Math.random() * 1.8,
      vy: 0.5 + Math.random() * 0.7,
      vx: -0.2 + Math.random() * 0.4,
      alpha: isCrystal ? 0.65 + Math.random() * 0.25 : 0.45 + Math.random() * 0.35,
      sway: Math.random() * Math.PI * 2,
      crystal: isCrystal
    };
  }

  function drawCrystal(x, y, r, alpha) {
    ctx.strokeStyle = `rgba(255, 255, 255, ${alpha})`;
    ctx.lineWidth = 1.1;
    ctx.beginPath();
    for (let a = 0; a < 3; a++) {
      const ang = (a * Math.PI) / 3;
      const dx = Math.cos(ang) * r;
      const dy = Math.sin(ang) * r;
      ctx.moveTo(x - dx, y - dy);
      ctx.lineTo(x + dx, y + dy);
    }
    ctx.stroke();
  }

  // Tugma bosilganda yengil qor uchqunlari sochiladi
  document.addEventListener('click', (e) => {
    const btn = e.target && e.target.closest('button, .tab, .fbtn, .shift-btn, .day-btn, .btn');
    if (!btn) return;
    const rect = btn.getBoundingClientRect();
    for (let i = 0; i < 7; i++) {
      bursts.push({
        x: rect.left + Math.random() * rect.width,
        y: rect.top + 2,
        r: 1.4 + Math.random() * 1.6,
        vx: -1.1 + Math.random() * 2.2,
        vy: 1.1 + Math.random() * 1.8,
        alpha: 0.85
      });
    }
  }, true);

  function tick() {
    ctx.clearRect(0, 0, W, H);

    for (let i = 0; i < flakes.length; i++) {
      const f = flakes[i];
      f.sway += 0.018;
      f.x += f.vx + Math.sin(f.sway) * 0.22;
      f.y += f.vy;

      if (f.y > H + 12) {
        flakes[i] = createFlake(-10, f.crystal);
        continue;
      }
      if (f.x < -12) f.x = W + 10;
      if (f.x > W + 12) f.x = -10;

      if (f.crystal) {
        drawCrystal(f.x, f.y, f.r, f.alpha);
      } else {
        ctx.fillStyle = `rgba(255, 255, 255, ${f.alpha})`;
        ctx.beginPath();
        ctx.arc(f.x, f.y, f.r, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    for (let i = bursts.length - 1; i >= 0; i--) {
      const p = bursts[i];
      p.x += p.vx;
      p.y += p.vy;
      p.vy += 0.08;
      p.alpha -= 0.025;
      if (p.alpha <= 0 || p.y > H + 10) {
        bursts.splice(i, 1);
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
