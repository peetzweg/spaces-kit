// Every docs page: the menu folds on a phone, code blocks copy, and "On this page" marks the section in view.
(function () {
  var side = document.getElementById("side"), small = matchMedia("(max-width: 820px)");
  function fit() { if (side) side.open = !small.matches; }
  fit(); small.addEventListener("change", fit);

  document.querySelectorAll("[data-copy-pre]").forEach(function (b) {
    b.addEventListener("click", function () {
      var text = b.closest(".code").querySelector("pre").textContent;
      var done = function () { b.textContent = "Copied"; setTimeout(function () { b.textContent = "Copy"; }, 1400); };
      if (navigator.clipboard) navigator.clipboard.writeText(text).then(done, done); else done();
    });
  });

  var links = Array.prototype.slice.call(document.querySelectorAll(".toc a[href^='#']"));
  if (!links.length || !("IntersectionObserver" in window)) return;
  var byId = {};
  links.forEach(function (a) { byId[a.getAttribute("href").slice(1)] = a; });
  var seen = new IntersectionObserver(function (entries) {
    entries.forEach(function (e) {
      if (!e.isIntersecting) return;
      links.forEach(function (a) { a.classList.remove("here"); });
      var a = byId[e.target.id]; if (a) a.classList.add("here");
    });
  }, { rootMargin: "0px 0px -70% 0px" });
  Object.keys(byId).forEach(function (id) { var h = document.getElementById(id); if (h) seen.observe(h); });
})();
