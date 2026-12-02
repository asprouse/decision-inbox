// Explainer kit runtime: renders <pre class="mermaid"> diagrams in the page's theme,
// lays flowcharts out with ELK, shows diagram errors in place, and adds a light/dark toggle.
import mermaid from "/vendor/mermaid/mermaid.esm.min.mjs";
import elkLayouts from "/vendor/layout-elk/mermaid-layout-elk.esm.min.mjs";

mermaid.registerLayoutLoaders(elkLayouts);

const token = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

// Semantic classes every flowchart can use: A:::accent, B:::good, C:::bad, D:::warn, E:::info, F:::muted
function classDefs() {
  const def = (name, fill, stroke, color = token("--ink")) => `classDef ${name} fill:${fill},stroke:${stroke},color:${color},stroke-width:1.5px`;
  return [
    def("accent", token("--accent-soft"), token("--accent")),
    def("good", token("--good-soft"), token("--good")),
    def("bad", token("--bad-soft"), token("--bad")),
    def("warn", token("--warn-soft"), token("--warn")),
    def("info", token("--info-soft"), token("--info")),
    def("muted", token("--surface-2"), token("--line-2"), token("--ink-2")) + ",stroke-dasharray:4 3",
    def("solid", token("--accent"), token("--accent"), token("--on-accent")),
  ].join("\n");
}

function configure() {
  mermaid.initialize({
    startOnLoad: false,
    securityLevel: "strict",
    theme: "base",
    layout: "elk",
    fontFamily: token("--sans"),
    themeVariables: {
      fontFamily: token("--sans"),
      fontSize: "15px",
      background: token("--surface"),
      primaryColor: token("--surface"),
      primaryBorderColor: token("--line-2"),
      primaryTextColor: token("--ink"),
      secondaryColor: token("--accent-soft"),
      secondaryBorderColor: token("--accent"),
      tertiaryColor: token("--surface-2"),
      tertiaryBorderColor: token("--line"),
      lineColor: token("--ink-3"),
      textColor: token("--ink"),
      mainBkg: token("--surface"),
      nodeBorder: token("--line-2"),
      clusterBkg: token("--bg"),
      clusterBorder: token("--line"),
      edgeLabelBackground: token("--surface"),
      noteBkgColor: token("--warn-soft"),
      noteBorderColor: token("--warn"),
      noteTextColor: token("--ink"),
      actorBkg: token("--surface"),
      actorBorder: token("--accent"),
      actorTextColor: token("--ink"),
      signalColor: token("--ink-2"),
      signalTextColor: token("--ink"),
      labelBoxBkgColor: token("--surface-2"),
      labelBoxBorderColor: token("--line-2"),
      activationBkgColor: token("--accent-soft"),
      activationBorderColor: token("--accent"),
      sequenceNumberColor: token("--on-accent"),
      git0: token("--accent"), git1: token("--info"), git2: token("--warn"), git3: token("--good"),
      cScale0: token("--accent-soft"), cScale1: token("--info-soft"), cScale2: token("--warn-soft"), cScale3: token("--good-soft"),
    },
    flowchart: { curve: "basis", padding: 14, nodeSpacing: 40, rankSpacing: 56, htmlLabels: true },
    sequence: { mirrorActors: false, actorMargin: 60, messageFontWeight: 400 },
    elk: { mergeEdges: false, nodePlacementStrategy: "BRANDES_KOEPF" },
  });
}

const isFlowchart = (src) => /^\s*(flowchart|graph)\b/.test(src);

// Labels may contain HTML such as <br/>, which the page parses into elements.
// Read the markup and decode entities only, so the source reaches Mermaid as written.
export function mermaidSource(el) {
  const t = document.createElement("textarea");
  t.innerHTML = el.innerHTML;
  return t.value;
}

let renders = 0;
async function renderAll() {
  configure();
  for (const el of document.querySelectorAll("pre.mermaid")) {
    el.dataset.source ??= mermaidSource(el);
    const src = el.dataset.source.trim();
    const full = isFlowchart(src) ? `${src}\n${classDefs()}` : src;
    try {
      const { svg } = await mermaid.render(`x-mermaid-${++renders}`, full);
      el.innerHTML = svg;
      el.dataset.rendered = "ok";
    } catch (e) {
      el.dataset.rendered = "error";
      el.innerHTML = "";
      const box = document.createElement("div");
      box.className = "x-diagram-error";
      box.textContent = `Diagram error: ${e.message ?? e}`;
      el.append(box);
    }
  }
  document.documentElement.dataset.diagrams = "done";
}

function themeToggle() {
  if (document.querySelector(".x-theme-toggle") || window.self !== window.top) return;
  const b = document.createElement("button");
  b.className = "x-theme-toggle";
  b.type = "button";
  const dark = () => document.documentElement.dataset.theme === "dark" || (!document.documentElement.dataset.theme && matchMedia("(prefers-color-scheme: dark)").matches);
  const label = () => (b.textContent = dark() ? "light" : "dark");
  b.addEventListener("click", () => {
    document.documentElement.dataset.theme = dark() ? "light" : "dark";
    label();
    renderAll();
  });
  label();
  document.body.append(b);
}

// A parent page (the decision inbox) can set the theme with postMessage({ theme: "dark" }).
window.addEventListener("message", (e) => {
  if (e.data?.theme) {
    document.documentElement.dataset.theme = e.data.theme;
    renderAll();
  }
});
matchMedia("(prefers-color-scheme: dark)").addEventListener("change", renderAll);

// Deciding on the page: each option of a decision tied to one of the inbox's questions (data-ask) can
// be chosen. Inside the inbox, the choice is picked on its card (ready to send); in a tab of its own,
// it opens the inbox on that session with the choice picked. The answer is sent from the inbox.
function decide() {
  const session = document.querySelector('meta[name="x-session"]')?.content;
  const slug = location.pathname.split("/").filter(Boolean).pop();
  let fresh = 0;
  for (const block of document.querySelectorAll(".x-decision[data-ask]")) {
    const ask = block.dataset.ask;
    const nth = ask === "new" ? ++fresh : 0;
    const opts = [...block.querySelectorAll(".x-option")];
    opts.forEach((li, k) => {
      li.classList.add("x-choosable");
      li.tabIndex = 0;
      li.title = "Choose this (you send it from the inbox)";
      const choose = () => {
        opts.forEach((o) => o.classList.toggle("is-chosen", o === li));
        const pick = { ask, nth, option: k + 1, slug };
        if (window.parent !== window) window.parent.postMessage({ decide: pick }, "*");
        else if (session) window.open(`/#s=${session}&pick=${encodeURIComponent(ask)}:${k + 1}${nth ? `:${nth}` : ""}&page=${encodeURIComponent(slug)}`, "decision-inbox");
      };
      li.addEventListener("click", (e) => !e.target.closest("a") && choose());
      li.addEventListener("keydown", (e) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), choose()));
    });
  }
}

themeToggle();
renderAll();
decide();
