// leasyd.com: small behaviours, each only where its elements exist.
//  - landing page: the hero's screenshot carousel, the Leasyd AI clip, the tabbed product showcases, the typing MCP card
//  - docs: a Copy button on each code block, and the contents link of the section being read marked as active
(function () {
  const still = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  // Clips play muted on a loop; not for visitors who asked for less motion (they see the poster).
  document.querySelectorAll("video.clip").forEach((v) => {
    if (still) { v.removeAttribute("autoplay"); v.pause(); }
  });

  // Hero carousel
  const show = document.getElementById("showcase");
  if (show) {
    const imgs = show.querySelectorAll(".screen img"), dots = show.querySelectorAll(".dots .d"), cap = document.getElementById("caption");
    let i = 0, timer;
    const go = (n) => {
      i = (n + imgs.length) % imgs.length;
      imgs.forEach((im, k) => { im.classList.toggle("on", k === i); if (k === i) im.loading = "eager"; });
      dots.forEach((d, k) => d.classList.toggle("on", k === i));
      cap.textContent = imgs[i].dataset.caption || "";
    };
    const auto = () => { clearInterval(timer); if (!still) timer = setInterval(() => go(i + 1), 4500); };
    dots.forEach((d, k) => d.addEventListener("click", () => { go(k); auto(); }));
    document.getElementById("prev").addEventListener("click", () => { go(i - 1); auto(); });
    document.getElementById("next").addEventListener("click", () => { go(i + 1); auto(); });
    auto();
  }

  // Tabbed showcases: a tab shows its screenshot (click, or arrow keys / Home / End between tabs, as ARIA tabs do)
  document.querySelectorAll(".tabshow").forEach((box) => {
    const tabs = [...box.querySelectorAll('[role="tab"]')], imgs = box.querySelectorAll(".stage-screen img"), panel = box.querySelector('[role="tabpanel"]');
    const pick = (n, focus) => {
      tabs.forEach((t, k) => { t.setAttribute("aria-selected", String(k === n)); t.tabIndex = k === n ? 0 : -1; });
      imgs.forEach((im, k) => { im.classList.toggle("on", k === n); if (k === n) im.loading = "eager"; });
      panel.setAttribute("aria-labelledby", tabs[n].id);
      if (focus) tabs[n].focus();
    };
    tabs.forEach((t, k) => {
      t.addEventListener("click", () => pick(k, false));
      t.addEventListener("keydown", (e) => {
        const to = { ArrowDown: k + 1, ArrowRight: k + 1, ArrowUp: k - 1, ArrowLeft: k - 1, Home: 0, End: tabs.length - 1 }[e.key];
        if (to === undefined) return;
        e.preventDefault();
        pick((to + tabs.length) % tabs.length, true);
      });
    });
  });

  // The MCP card types questions
  document.querySelectorAll(".typed").forEach((el) => {
    const lines = (el.dataset.lines || "").split("|");
    if (still) { el.textContent = lines[0]; return; }
    let l = 0, c = 0, back = false;
    const tick = () => {
      const s = lines[l];
      if (!back) { c++; if (c > s.length) { back = true; setTimeout(tick, 1800); return; } }
      else { c -= 2; if (c <= 0) { c = 0; back = false; l = (l + 1) % lines.length; } }
      el.textContent = s.slice(0, c);
      setTimeout(tick, back ? 18 : 42);
    };
    tick();
  });

  // Docs: a Copy button on each code block
  document.querySelectorAll(".prose pre").forEach((pre) => {
    const box = document.createElement("div");
    box.className = "codebox";
    pre.parentNode.insertBefore(box, pre);
    box.appendChild(pre);
    const btn = document.createElement("button");
    btn.type = "button"; btn.className = "copy"; btn.textContent = "Copy"; btn.setAttribute("aria-label", "Copy code");
    let reset;
    btn.addEventListener("click", async () => {
      const text = pre.innerText.replace(/\n$/, "");
      try { await navigator.clipboard.writeText(text); }
      catch {   // no clipboard API (old browser, or not https): select the text so it can be copied by hand
        const r = document.createRange(); r.selectNodeContents(pre);
        const sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(r);
        return;
      }
      btn.textContent = "Copied"; btn.classList.add("done");
      clearTimeout(reset);
      reset = setTimeout(() => { btn.textContent = "Copy"; btn.classList.remove("done"); }, 1600);
    });
    box.appendChild(btn);
  });

  // Docs: mark the contents link of the section in view
  const toc = document.querySelector(".doc-toc");
  if (toc && "IntersectionObserver" in window) {
    const links = new Map();
    toc.querySelectorAll('a[href^="#"]').forEach((a) => {
      const target = document.getElementById(decodeURIComponent(a.getAttribute("href").slice(1)));
      if (target) links.set(target, a);
    });
    const visible = new Set();
    const mark = () => {
      // the first section whose heading is in the reading band; else keep the last one marked
      const top = [...links.keys()].filter((h) => visible.has(h)).sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top)[0];
      if (!top) return;
      links.forEach((a, h) => { const on = h === top; a.classList.toggle("active", on); if (on) a.setAttribute("aria-current", "location"); else a.removeAttribute("aria-current"); });
    };
    const io = new IntersectionObserver((entries) => {
      entries.forEach((e) => { if (e.isIntersecting) visible.add(e.target); else visible.delete(e.target); });
      mark();
    }, { rootMargin: "-80px 0px -60% 0px" });
    links.forEach((_, h) => io.observe(h));
  }
})();
