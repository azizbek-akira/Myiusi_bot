// IUSI WebApp — Qishki qor effekti (barcha qorlar kristall, silliq chetlar, bosganda to'kilish)
// O'chirish uchun ushbu faylni o'chirish kifoya — asosiy tizimga ta'sir qilmaydi.
(function () {
  if (window.__iusiSnowLoaded) return;
  window.__iusiSnowLoaded = true;

  // 1. Tugma va kartalar tepasida yumshoq, chetlari tekis qor uyumi
  const snowWaveSvg = encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 12" preserveAspectRatio="none">' +
    '<path d="M0,12 Q10,4 24,7 T52,5 T84,7 T108,5 Q116,6 120,12 Z" fill="rgba(255,255,255,0.94)"/>' +
    '</svg>'
  );
  const style = document.createElement('style');
  style.textContent = `
    .search-wrap, .card, .shift-btn.active {
      position: relative;
    }
    .search-wrap::before, .card::before, .shift-btn.active::before {
      content: "";
      position: absolute;
      top: -5px; left: 14px; right: 14px; height: 8px;
      background: url("data:image/svg+xml,${snowWaveSvg}") no-repeat center bottom / 100% 100%;
      pointer-events: none;
      z-index: 2;
      opacity: 0.95;
      transition: opacity 0.35s ease, transform 0.35s ease;
    }
    .snow-shed::before {
      opacity: 0 !important;
      transform: translateY(6px);
    }
  `;
  document.head.appendChild(style);

  // 2. Haqiqiy kristall qor parchalari (hammasi kristall, 60fps)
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
  const MAX_FLAKES = 22;

  for (let i = 0; i < MAX_FLAKES; i++) {
    flakes.push(createFlake(Math.random() * H));
  }

  function createFlake(yStart = -14) {
    return {
      x: Math.random() * W,
      y: yStart,
      r: 3.2 + Math.random() * 2.8,
      vy: 0.5 + Math.random() * 0.65,
      vx: -0.2 + Math.random() * 0.4,
      alpha: 0.55 + Math.random() * 0.35,
      sway: Math.random() * Math.PI * 2,
      rot: Math.random() * Math.PI,
      rotSpeed: (Math.random() - 0.5) * 0.02
    };
  }

  function drawCrystal(x, y, r, rot, alpha) {
    ctx.strokeStyle = `rgba(255, 255, 255, ${alpha})`;
    ctx.lineWidth = 1.1;
    ctx.beginPath();
    for (let a = 0; a < 3; a++) {
      const ang = rot + (a * Math.PI) / 3;
      const dx = Math.cos(ang) * r;
      const dy = Math.sin(ang) * r;
      ctx.moveTo(x - dx, y - dy);
      ctx.lineTo(x + dx, y + dy);
    }
    ctx.stroke();
  }

  // Tugma yoki karta bosilganda ustidagi qor to'kilib tushadi
  document.addEventListener('click', (e) => {
    const target = e.target && e.target.closest('button, .tab, .fbtn, .shift-btn, .day-btn, .btn, .search-wrap, .card');
    if (!target) return;

    target.classList.add('snow-shed');
    clearTimeout(target.__snowTimer);
    target.__snowTimer = setTimeout(() => {
      target.classList.remove('snow-shed');
    }, 3200);

    const rect = target.getBoundingClientRect();
    for (let i = 0; i < 10; i++) {
      bursts.push({
        x: rect.left + 12 + Math.random() * Math.max(10, rect.width - 24),
        y: rect.top + 2,
        r: 2.2 + Math.random() * 1.8,
        vx: -1.1 + Math.random() * 2.2,
        vy: 1.1 + Math.random() * 1.9,
        rot: Math.random() * Math.PI,
        alpha: 0.9
      });
    }
  }, true);

  function tick() {
    ctx.clearRect(0, 0, W, H);

    for (let i = 0; i < flakes.length; i++) {
      const f = flakes[i];
      f.sway += 0.018;
      f.rot += f.rotSpeed;
      f.x += f.vx + Math.sin(f.sway) * 0.22;
      f.y += f.vy;

      if (f.y > H + 14) {
        flakes[i] = createFlake(-12);
        continue;
      }
      if (f.x < -14) f.x = W + 12;
      if (f.x > W + 14) f.x = -12;

      drawCrystal(f.x, f.y, f.r, f.rot, f.alpha);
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
      drawCrystal(p.x, p.y, p.r, p.rot, p.alpha);
    }

    requestAnimationFrame(tick);
  }

  requestAnimationFrame(tick);
})();
