try {
  var t = localStorage.getItem("tomia.theme");
  if (t === "light" || t === "dark") document.documentElement.dataset.theme = t;
  else if (t !== "system") document.documentElement.dataset.theme = "dark";
} catch (e) {
  document.documentElement.dataset.theme = "dark";
}
