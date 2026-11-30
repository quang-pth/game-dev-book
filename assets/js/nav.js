/* Mobile sidebar toggle + scroll-spy highlighting for the in-page TOC. */
(function () {
  "use strict";

  function initSidebarToggle() {
    var toggle = document.querySelector(".menu-toggle");
    var sidebar = document.querySelector(".sidebar");
    if (!toggle || !sidebar) return;

    function close() {
      sidebar.classList.remove("is-open");
      toggle.setAttribute("aria-expanded", "false");
    }

    toggle.addEventListener("click", function () {
      var isOpen = sidebar.classList.toggle("is-open");
      toggle.setAttribute("aria-expanded", String(isOpen));
    });

    document.addEventListener("click", function (event) {
      if (!sidebar.classList.contains("is-open")) return;
      if (sidebar.contains(event.target) || toggle.contains(event.target)) return;
      close();
    });

    sidebar.addEventListener("click", function (event) {
      if (event.target.closest("a")) close();
    });
  }

  function initScrollSpy() {
    var links = document.querySelectorAll(".sidebar nav a[href*='#']");
    if (!links.length || !("IntersectionObserver" in window)) return;

    var map = {};
    links.forEach(function (link) {
      var id = link.getAttribute("href").split("#")[1];
      if (id) map[id] = link;
    });

    var targets = Object.keys(map)
      .map(function (id) { return document.getElementById(id); })
      .filter(Boolean);

    if (!targets.length) return;

    var observer = new IntersectionObserver(function (entries) {
      entries.forEach(function (entry) {
        var link = map[entry.target.id];
        if (!link) return;
        if (entry.isIntersecting) {
          links.forEach(function (l) { l.classList.remove("active"); });
          link.classList.add("active");
        }
      });
    }, { rootMargin: "-20% 0px -70% 0px", threshold: 0 });

    targets.forEach(function (target) { observer.observe(target); });
  }

  // Display formulas wider than the text column: set them smaller to fit (down to 70%;
  // past that they scroll sideways)
  function fitFormulas() {
    var els = document.querySelectorAll(".math-display");
    for (var i = 0; i < els.length; i++) {
      var el = els[i];
      el.style.fontSize = "";
      if (el.scrollWidth > el.clientWidth + 1) {
        var k = Math.max(70, Math.floor((el.clientWidth / el.scrollWidth) * 100));
        el.style.fontSize = k + "%";
        // (padding and the equation number do not shrink with the text: step down until it fits)
        while (k > 70 && el.scrollWidth > el.clientWidth + 1) {
          k -= 2;
          el.style.fontSize = k + "%";
        }
      }
    }
  }

  document.addEventListener("DOMContentLoaded", function () {
    initSidebarToggle();
    initScrollSpy();
    fitFormulas();
  });
  window.addEventListener("load", fitFormulas); // (again once the fonts are in)
  var fitTimer = null;
  window.addEventListener("resize", function () {
    clearTimeout(fitTimer);
    fitTimer = setTimeout(fitFormulas, 150);
  });
})();
