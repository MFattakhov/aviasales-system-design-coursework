// ============================================================
// granite -- slide engine + charts + histogram
// ============================================================

(() => {
  const slides = Array.from(document.querySelectorAll(".slide"));
  const total = slides.length;
  const counterCur = document.getElementById("counter-cur");
  const counterTot = document.getElementById("counter-tot");
  const progBar    = document.getElementById("prog-bar");
  const btnPrev    = document.getElementById("prev");
  const btnNext    = document.getElementById("next");
  const btnPlay    = document.getElementById("play");
  const timerEl    = document.getElementById("timer");

  counterTot.textContent = String(total).padStart(2, "0");

  let cur = 0;
  let playing = false;
  let playT = null;
  // 8 min total / 12 slides = 40s default; some slides longer
  const dwell = [25, 40, 50, 50, 55, 50, 50, 45, 50, 45, 45, 35];

  function pad(n) { return String(n).padStart(2, "0"); }

  function go(i, push = true) {
    if (i < 0) i = 0;
    if (i >= total) i = total - 1;
    slides[cur].classList.remove("active");
    cur = i;
    slides[cur].classList.add("active");
    counterCur.textContent = pad(cur + 1);
    progBar.style.width = ((cur + 1) / total * 100) + "%";
    if (push) {
      try { history.replaceState(null, "", "#" + (cur + 1)); } catch (e) {}
    }
  }

  function next() { go(cur + 1); }
  function prev() { go(cur - 1); }

  btnNext.addEventListener("click", next);
  btnPrev.addEventListener("click", prev);

  function startPlay() {
    playing = true;
    btnPlay.innerHTML = "&#10073;&#10073; pause";
    schedule();
  }
  function stopPlay() {
    playing = false;
    btnPlay.innerHTML = "&#9656; play";
    if (playT) { clearTimeout(playT); playT = null; }
  }
  function schedule() {
    if (!playing) return;
    const s = (dwell[cur] || 40) * 1000;
    playT = setTimeout(() => {
      if (cur < total - 1) { next(); schedule(); }
      else stopPlay();
    }, s);
  }
  btnPlay.addEventListener("click", () => { playing ? stopPlay() : startPlay(); });

  // timer
  let t0 = Date.now();
  let elapsed = 0;
  function tick() {
    const e = Math.floor((Date.now() - t0 + elapsed) / 1000);
    timerEl.textContent = pad(Math.floor(e / 60)) + ":" + pad(e % 60);
  }
  setInterval(tick, 500);
  // reset on first nav
  let firstNav = true;

  document.addEventListener("keydown", (e) => {
    if (e.key === "ArrowRight" || e.key === " " || e.key === "Enter" || e.key === "PageDown") {
      e.preventDefault();
      if (playing && e.key === " ") stopPlay();
      next();
      if (firstNav) { t0 = Date.now(); elapsed = 0; firstNav = false; }
    } else if (e.key === "ArrowLeft" || e.key === "PageUp") {
      e.preventDefault();
      prev();
    } else if (e.key === "Home") {
      go(0);
    } else if (e.key === "End") {
      go(total - 1);
    } else if (e.key.toLowerCase() === "p") {
      playing ? stopPlay() : startPlay();
    } else if (e.key.toLowerCase() === "g") {
      const n = parseInt(prompt("go to slide #"), 10);
      if (!isNaN(n)) go(n - 1);
    } else if (e.key.toLowerCase() === "s") {
      // toggle screenshot mode (hide HUD)
      document.body.classList.toggle("screenshot-mode");
    } else if (e.key.toLowerCase() === "r") {
      // reset timer
      t0 = Date.now(); elapsed = 0;
    }
  });

  // initial slide from URL
  const hash = parseInt((location.hash || "#1").slice(1), 10);
  go(isNaN(hash) ? 0 : hash - 1, false);

  // ============================================================
  // hour-of-day histogram (granite docs §1.2)
  // values: percent of daily traffic per hour 00..23
  // ============================================================
  const hourVals = [
    0.3, 0.3, 0.3, 0.3, 0.3, 0.3, 0.3, 0.3,        // 00..07 ~0%
    1, 3, 6, 9, 11, 12,                             // 08..13
    13,                                              // 14 peak
    12, 10, 8, 7, 5, 4, 3, 2, 2                     // 15..23
  ];
  const hist = document.getElementById("hour-hist");
  if (hist) {
    const peak = Math.max(...hourVals);
    hourVals.forEach((v, h) => {
      const bar = document.createElement("div");
      bar.className = "b" + (v === peak ? " peak" : v < 1 ? " off" : "");
      bar.style.height = Math.max(2, (v / peak) * 96) + "%";
      bar.title = `${pad(h)}:00 -- ${v}%`;
      hist.appendChild(bar);
    });
  }
  const histAxis = document.getElementById("hour-hist-axis");
  if (histAxis) {
    for (let h = 0; h < 24; h++) {
      const cell = document.createElement("span");
      cell.textContent = h % 3 === 0 ? pad(h) : "";
      histAxis.appendChild(cell);
    }
  }

  // ============================================================
  // TCO donut (Chart.js)
  // ============================================================
  function buildDonut() {
    const cv = document.getElementById("tco-donut");
    if (!cv || !window.Chart) return;
    if (cv.__rendered) return;
    cv.__rendered = true;

    const items = [
      { label: "Люди",        sub: "SRE + 0,3 BE", value: 94080, color: "#c0533a" },
      { label: "Разработка",  sub: "разовые часы", value: 38800, color: "#d4ba6c" },
      { label: "Инфра",       sub: "+ staging 2,5 %", value: 26350, color: "#6b8a99" },
      { label: "Infra-setup", sub: "разовые",     value: 6000,  color: "#7e8b62" },
      { label: "Скрытые",     sub: "транзит, drill", value: 2240,  color: "#76736d" },
    ];
    const total = items.reduce((a, b) => a + b.value, 0);

    new Chart(cv, {
      type: "doughnut",
      data: {
        labels: items.map(i => i.label),
        datasets: [{
          data: items.map(i => i.value),
          backgroundColor: items.map(i => i.color),
          borderColor: "#0c0d0e",
          borderWidth: 2,
          hoverOffset: 6,
        }]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        cutout: "62%",
        layout: { padding: 0 },
        animation: { animateRotate: true, duration: 900, easing: "easeOutCubic" },
        plugins: {
          legend: { display: false },
          tooltip: {
            backgroundColor: "#171818",
            titleColor: "#f5efe1",
            bodyColor: "#c9c4bc",
            borderColor: "#3a3b3c",
            borderWidth: 1,
            titleFont: { family: "Fraunces", style: "italic", weight: "600", size: 14 },
            bodyFont: { family: "JetBrains Mono", size: 11 },
            callbacks: {
              label: (ctx) => ` ${ctx.label}: $${ctx.parsed.toLocaleString()}`
            }
          }
        }
      }
    });

    // hand-built legend
    const lg = document.getElementById("tco-legend");
    if (lg) {
      lg.innerHTML = items.map(it => {
        const pct = ((it.value / total) * 100).toFixed(0);
        const k   = (it.value / 1000).toFixed(1);
        return `
          <div style="display:grid; grid-template-columns: 10px 1fr auto; gap: 10px; align-items: baseline; padding: 6px 0; border-bottom: 1px solid var(--line);">
            <span style="display:block; width:10px; height:10px; background:${it.color}; align-self:center;"></span>
            <div>
              <div style="font-family: var(--font-display); font-style: italic; font-weight: 600; font-size: 17px; color: var(--stone-50); line-height: 1.1;">${it.label}</div>
              <div style="font-family: var(--font-mono); font-size: 10px; color: var(--stone-400); letter-spacing: 0.08em; margin-top: 2px;">${it.sub}</div>
            </div>
            <div style="text-align:right;">
              <div style="font-family: var(--font-mono); font-size: 13.5px; color: var(--quartz); font-feature-settings: 'tnum';">$${k}k</div>
              <div style="font-family: var(--font-mono); font-size: 10px; color: var(--stone-500); margin-top: 2px;">${pct}%</div>
            </div>
          </div>`;
      }).join("");
    }
  }
  // try multiple times in case slide hasn't been visible yet
  setTimeout(buildDonut, 200);
  setTimeout(buildDonut, 800);
  setTimeout(buildDonut, 2000);

  // expose for screenshot harness
  window.__granite = {
    go, next, prev, total,
    current: () => cur,
    rebuild: buildDonut,
  };
})();
