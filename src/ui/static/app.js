// rulecast ui (experimental). Plain script, no dependency, no build step.
// Every string from the server is rendered as text: elements are built with createElement and text nodes only.
"use strict";

(function (root) {
  // ---------------------------------------------------------------------------------------------------------------
  // Pure helpers (no DOM access; unit-tested in node)
  // ---------------------------------------------------------------------------------------------------------------

  /** Attributes the renderer may set. Anything else (on*, href, src, style, ...) is dropped. */
  var SAFE_ATTRS = ["class", "type", "value", "title", "placeholder", "name", "id", "for", "role", "colspan", "min", "max", "step", "aria-label", "aria-current", "scope", "autocomplete"];

  /** An element description: `h("td", {class: "x"}, ["text", h(...)])`. Strings become text nodes. */
  function h(tag, props, children) {
    return { tag: String(tag), props: props || {}, children: children === undefined ? [] : [].concat(children) };
  }

  /** Builds DOM nodes from a description using only createElement, createTextNode and setAttribute. */
  function render(doc, desc) {
    if (desc === null || desc === undefined || desc === false) return doc.createTextNode("");
    if (typeof desc !== "object") return doc.createTextNode(String(desc));
    var el = doc.createElement(desc.tag);
    var props = desc.props;
    for (var key in props) {
      if (!Object.prototype.hasOwnProperty.call(props, key)) continue;
      var v = props[key];
      if (v === undefined || v === null || v === false) continue;
      if (key === "onClick" || key === "onChange" || key === "onSubmit" || key === "onInput") {
        el.addEventListener(key.slice(2).toLowerCase(), v);
      } else if (key === "checked" || key === "selected" || key === "disabled" || key === "hidden") {
        el[key] = true;
      } else if (SAFE_ATTRS.indexOf(key) !== -1) {
        el.setAttribute(key, String(v));
      }
    }
    for (var i = 0; i < desc.children.length; i++) el.appendChild(render(doc, desc.children[i]));
    return el;
  }

  /** Replaces the children of `el` with the rendered description(s). */
  function mount(doc, el, descs) {
    while (el.firstChild) el.removeChild(el.firstChild);
    var list = [].concat(descs);
    for (var i = 0; i < list.length; i++) el.appendChild(render(doc, list[i]));
  }

  /** Line diff (LCS) of two texts: [{op: " " | "-" | "+", text}]. Large inputs fall back to a plain before/after. */
  function lineDiff(a, b) {
    var x = String(a).split(/\r?\n/);
    var y = String(b).split(/\r?\n/);
    var out = [];
    var i;
    var j;
    if (x.length * y.length > 4000000) {
      for (i = 0; i < x.length; i++) out.push({ op: "-", text: x[i] });
      for (j = 0; j < y.length; j++) out.push({ op: "+", text: y[j] });
      return out;
    }
    var n = x.length;
    var m = y.length;
    var t = [];
    for (i = 0; i <= n; i++) t.push(new Uint32Array(m + 1));
    for (i = n - 1; i >= 0; i--) {
      for (j = m - 1; j >= 0; j--) t[i][j] = x[i] === y[j] ? t[i + 1][j + 1] + 1 : Math.max(t[i + 1][j], t[i][j + 1]);
    }
    i = 0;
    j = 0;
    while (i < n && j < m) {
      if (x[i] === y[j]) {
        out.push({ op: " ", text: x[i] });
        i++;
        j++;
      } else if (t[i + 1][j] >= t[i][j + 1]) {
        out.push({ op: "-", text: x[i++] });
      } else {
        out.push({ op: "+", text: y[j++] });
      }
    }
    while (i < n) out.push({ op: "-", text: x[i++] });
    while (j < m) out.push({ op: "+", text: y[j++] });
    return out;
  }

  /** One-line summary of a plan step. */
  function stepText(s) {
    switch (s.op) {
      case "copy-dir": return "copy " + s.from + " -> " + s.to;
      case "verify": return "verify " + s.path;
      case "backup-dir": return "back up " + s.from + " -> " + s.to;
      case "delete-dir": return "remove " + s.path;
      case "set-override": return "set " + s.name + " in " + s.file + ": " + String(s.from) + " -> " + String(s.to);
      case "archive": return "archive " + s.from + " -> " + s.to;
      case "unarchive": return "unarchive " + s.from + " -> " + s.to;
      default: return String(s.op);
    }
  }

  function diagText(d) {
    return d.code + ": " + d.message + (d.path ? " (" + d.path + ")" : "") + (d.hint ? " - hint: " + d.hint : "");
  }

  /** Bytes as a short human size: 0 B, 812 B, 1.4 kB, 3.2 MB. */
  function fmtBytes(n) {
    var v = Number(n);
    if (!isFinite(v) || v < 0) return String(n);
    if (v < 1000) return v + " B";
    var units = ["kB", "MB", "GB", "TB"];
    var i = -1;
    do { v /= 1000; i++; } while (v >= 1000 && i < units.length - 1);
    return (v < 10 ? v.toFixed(1) : String(Math.round(v))) + " " + units[i];
  }

  /** An ISO timestamp as "2026-01-31 14:05" in local time; anything unparsable is returned as given. */
  function fmtDate(iso) {
    var d = new Date(iso);
    if (!iso || isNaN(d.getTime())) return iso ? String(iso) : "";
    function p(x) { return x < 10 ? "0" + x : String(x); }
    return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate()) + " " + p(d.getHours()) + ":" + p(d.getMinutes());
  }

  /** Last segment of a path, for either slash style: the name a person knows a repo by. */
  function baseName(path) {
    var parts = String(path).split(/[\\/]+/).filter(function (s) { return s !== ""; });
    return parts.length ? parts[parts.length - 1] : String(path);
  }

  /** Label and badge class for an override value. */
  function overrideBadge(value) {
    switch (value) {
      case "on": return { text: "Enabled", cls: "badge ok" };
      case "off": return { text: "Disabled", cls: "badge bad" };
      case "name-only": return { text: "Name only", cls: "badge warn" };
      case "user-invocable-only": return { text: "User only", cls: "badge warn" };
      default: return { text: String(value), cls: "badge" };
    }
  }

  /**
   * Description of a table. `cols` are header strings or `{label, cls}`; a column's `cls` is set on its header and its
   * cells. `rows` are arrays of cells (strings or descriptions). The table sits in its own scroll container, so a wide
   * table never makes the page scroll sideways.
   */
  function table(cols, rows) {
    var defs = cols.map(function (c) { return typeof c === "string" ? { label: c } : c; });
    return h("div", { class: "table-wrap" }, h("table", {}, [
      h("thead", {}, h("tr", {}, defs.map(function (c) { return h("th", { class: c.cls, scope: "col" }, c.label); }))),
      h("tbody", {}, rows.map(function (r) { return h("tr", {}, r.map(function (c, i) { return h("td", { class: defs[i] && defs[i].cls }, c); })); })),
    ]));
  }

  /** Form fields each action uses; "allowTracked" is shown for every action. */
  var ACTION_FIELDS = {
    move: ["to", "replace"],
    copy: ["to", "replace"],
    disable: ["in", "via"],
    enable: ["in"],
  };

  /** Whether the field `name` belongs on the Change form for `action`. */
  function fieldShown(action, name) {
    if (name === "allowTracked") return true;
    return (ACTION_FIELDS[action] || []).indexOf(name) !== -1;
  }

  var helpers = {
    h: h, render: render, mount: mount, lineDiff: lineDiff, stepText: stepText, diagText: diagText, table: table, fieldShown: fieldShown,
    fmtBytes: fmtBytes, fmtDate: fmtDate, baseName: baseName, overrideBadge: overrideBadge,
  };
  root.RulecastUi = helpers;

  if (typeof document === "undefined" || typeof window === "undefined" || !document.getElementById("app")) return;

  // ---------------------------------------------------------------------------------------------------------------
  // The page
  // ---------------------------------------------------------------------------------------------------------------

  var app = document.getElementById("app");
  var statusEl = document.getElementById("status");
  var repoSel = document.getElementById("repo");
  var repoPath = document.getElementById("repo-path");
  var contextEl = document.getElementById("context");
  var tabsEl = document.getElementById("tabs");
  var stopBtn = document.getElementById("stop");
  var state = { token: null, repos: [], repo: null, start: "", tab: "skills", stopped: false };
  var TABS = [["skills", "Skills"], ["doctor", "Doctor"], ["cost", "Cost"], ["usage", "Usage"], ["runs", "Backups"]];
  /** Tabs whose content depends on the selected repository; the others hide the repository bar. */
  var REPO_TABS = ["skills", "doctor", "cost"];

  function show(descs) { mount(document, app, descs); }
  function loading() { show(h("p", { class: "muted" }, "Loading…")); }

  function setStatus(text, isError) {
    statusEl.textContent = text || "";
    statusEl.className = isError ? "banner error" : "banner";
    statusEl.setAttribute("role", isError ? "alert" : "status");
    statusEl.hidden = !text;
  }

  /** A page with nothing to navigate: the header keeps only the name. */
  function bare(title, lines) {
    document.body.className = "bare";
    setStatus("");
    show(h("div", { class: "center" }, [h("h1", {}, title)].concat(lines.map(function (l) { return h("p", { class: "muted" }, l); }))));
  }

  function call(method, path, body) {
    var headers = { "X-Rulecast-Token": state.token || "" };
    var init = { method: method, headers: headers, cache: "no-store", credentials: "omit", redirect: "error" };
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    return fetch(path, init).then(function (r) {
      var type = r.headers.get("Content-Type") || "";
      var read = type.indexOf("application/json") === 0 ? r.json() : r.text();
      return read.then(function (doc) { return { status: r.status, doc: doc }; });
    });
  }

  /** GET/POST that resolves with the envelope's data, or rejects with an Error carrying the envelope. */
  function api(method, path, body) {
    return call(method, path, body).then(function (r) {
      if (typeof r.doc === "string") return r.status === 200 ? r.doc : Promise.reject(new Error("HTTP " + r.status));
      if (r.doc && r.doc.ok) return r.doc.data;
      var e = new Error(r.doc && r.doc.error ? r.doc.error.code + ": " + r.doc.error.message : "HTTP " + r.status);
      e.doc = r.doc;
      e.status = r.status;
      return Promise.reject(e);
    });
  }

  function q(path, params) {
    var parts = [];
    for (var k in params) if (params[k] !== undefined && params[k] !== null && params[k] !== "") parts.push(encodeURIComponent(k) + "=" + encodeURIComponent(params[k]));
    return parts.length ? path + "?" + parts.join("&") : path;
  }

  function fail(err) {
    if (state.stopped) return;
    if (err && err.status === 401) return bare("The session has ended", ["Run `rulecast ui` again to open a new one."]);
    setStatus(err && err.message ? err.message : String(err), true);
  }

  function diagList(diags) {
    if (!diags || !diags.length) return null;
    return h("ul", { class: "diags" }, diags.map(function (d) {
      return h("li", { class: d.severity }, [
        h("span", { class: "code" }, d.code),
        d.message,
        d.path ? h("span", { class: "more mono" }, d.path) : null,
        d.hint ? h("span", { class: "more" }, "Hint: " + d.hint) : null,
      ]);
    }));
  }

  function empty(title, text) {
    return h("div", { class: "empty" }, [h("strong", {}, title), text]);
  }

  function renderTabs() {
    mount(document, tabsEl, TABS.map(function (t) {
      var on = t[0] === state.tab;
      return h("button", { type: "button", class: on ? "tab active" : "tab", "aria-current": on ? "page" : false, onClick: function () { state.tab = t[0]; renderTabs(); route(); } }, t[1]);
    }));
    contextEl.hidden = REPO_TABS.indexOf(state.tab) === -1;
  }

  /** Repositories are listed by folder name; the full path of the selected one is shown next to the list. */
  function renderRepos() {
    var names = {};
    state.repos.forEach(function (r) { var n = baseName(r.root); names[n] = (names[n] || 0) + 1; });
    mount(document, repoSel, [h("option", { value: "" }, "Start folder")].concat(state.repos.map(function (r) {
      var n = baseName(r.root);
      return h("option", { value: r.id, selected: r.id === state.repo, title: r.root }, names[n] > 1 ? r.root : n);
    })));
    syncRepoPath();
  }

  function syncRepoPath() {
    var hit = state.repos.filter(function (r) { return r.id === state.repo; })[0];
    var text = hit ? hit.root : state.start;
    repoPath.textContent = text;
    repoPath.setAttribute("title", text);
  }

  function route() {
    setStatus("");
    if (state.tab === "skills") return viewSkills();
    if (state.tab === "doctor") return viewDoctor();
    if (state.tab === "cost") return viewCost(200000);
    if (state.tab === "usage") return viewUsage("30d");
    if (state.tab === "runs") return viewRuns();
  }

  // ---- skills list and detail ------------------------------------------------------------------------------------

  function skillBadges(s) {
    var o = overrideBadge(s.override);
    return h("span", { class: "badges" }, [
      h("span", { class: o.cls }, o.text),
      s.shadowedBy ? h("span", { class: "badge warn", title: "Another copy with the same name wins" }, "Shadowed") : null,
      s.writable ? null : h("span", { class: "badge", title: "rulecast cannot change this entry" }, "Read-only"),
    ]);
  }

  function viewSkills() {
    loading();
    api("GET", q("/api/inventory", { repo: state.repo })).then(function (doc) {
      state.start = state.repo ? state.start : doc.cwd;
      syncRepoPath();
      var rows = doc.skills.map(function (s) {
        return [
          h("div", {}, [
            h("button", { type: "button", class: "link", onClick: function () { viewSkill(s.id); } }, s.name),
            s.description ? h("span", { class: "desc-line" }, s.description) : null,
          ]),
          h("span", { class: "badge" }, s.scope),
          skillBadges(s),
          String(s.listingChars),
        ];
      });
      var filter = h("input", { type: "search", placeholder: "Filter by name", "aria-label": "Filter skills by name", autocomplete: "off", onInput: function (ev) {
        var needle = ev.target.value.trim().toLowerCase();
        var trs = app.querySelectorAll("tbody tr");
        for (var i = 0; i < trs.length; i++) trs[i].hidden = needle !== "" && doc.skills[i].name.toLowerCase().indexOf(needle) === -1;
      } });
      show([
        h("div", { class: "head" }, [
          h("h1", {}, ["Skills ", h("span", { class: "count" }, String(doc.skills.length))]),
          h("span", { class: "grow" }),
          doc.skills.length > 5 ? filter : null,
        ]),
        h("p", { class: "sub" }, "What Claude Code sees in this folder: personal, project, managed and plugin skills, after precedence and overrides."),
        doc.skills.length
          ? table(["Name", "Scope", "Status", { label: "Listing chars", cls: "num" }], rows)
          : empty("No skills found", "Nothing in the personal folder, this repository or the enabled plugins."),
        diagList(doc.diagnostics),
      ]);
    }, fail);
  }

  /** Skill detail; `notice` (optional) is shown in the plan box, e.g. the result of an apply. */
  function viewSkill(id, notice) {
    if (!notice) loading();
    return api("GET", q("/api/skills/" + id, { repo: state.repo })).then(function (doc) {
      var w = doc.winner;
      var copies = [w].concat(doc.shadowed);
      var o = overrideBadge(doc.override);
      show([
        h("button", { type: "button", class: "link back", onClick: viewSkills }, "← All skills"),
        h("div", { class: "head" }, [
          h("h1", {}, doc.name),
          h("span", { class: o.cls }, o.text),
          h("span", { class: "badge" }, "Visibility: " + doc.visibility),
        ]),
        doc.overrideFrom ? h("p", { class: "sub" }, ["Override set in ", h("span", { class: "mono" }, doc.overrideFrom)]) : h("p", { class: "sub" }, "No override set."),
        h("div", { class: "card" }, w.description !== undefined ? h("p", { class: "desc" }, w.description) : h("p", { class: "muted" }, "No description.")),
        h("h2", {}, copies.length > 1 ? "Copies (the first one wins)" : "Location"),
        table(["Scope", "Folder", { label: "Files", cls: "num" }, { label: "", cls: "actions" }], copies.map(function (e, i) {
          return [
            h("span", { class: "badge" }, e.scope),
            h("span", { class: "mono", title: e.hash || "" }, e.dir),
            String(e.files.length),
            [
              h("button", { type: "button", class: "btn small", onClick: function () { showMd(e.id); } }, "View SKILL.md"),
              i > 0 ? h("button", { type: "button", class: "btn small", onClick: function () { compare(w.id, e.id); } }, "Compare") : null,
            ],
          ];
        })),
        h("div", { id: "md-box", hidden: true }, [h("h2", { id: "md-title" }, "SKILL.md"), h("pre", { class: "md", id: "md" })]),
        h("h2", {}, "Files"),
        table(["Path", { label: "Size", cls: "num" }, "Hash"], w.files.map(function (f) {
          return [h("span", { class: "mono" }, f.path), fmtBytes(f.size), h("span", { class: "mono muted", title: f.hash }, f.hash.slice(0, 19))];
        })),
        h("h2", {}, "Change"),
        w.writable ? actionForm(w, doc.override) : h("div", { class: "card muted" }, "This entry is read-only (managed, plugin or synced by rulecast); change it at its source."),
        h("div", { id: "plan" }),
      ]);
      syncFields(document.querySelector("form.actions"));
      if (notice) mount(document, planBox(), notice);
    }, fail);
  }

  function openMd(title) {
    document.getElementById("md-title").textContent = title;
    var box = document.getElementById("md-box");
    box.hidden = false;
    box.scrollIntoView({ block: "nearest" });
    return document.getElementById("md");
  }

  function showMd(id) {
    api("GET", "/api/skills/" + id + "/skill-md").then(function (text) {
      openMd("SKILL.md").textContent = text;
    }, fail);
  }

  function compare(a, b) {
    Promise.all([api("GET", "/api/skills/" + a + "/skill-md"), api("GET", "/api/skills/" + b + "/skill-md")]).then(function (t) {
      mount(document, openMd("SKILL.md: this copy (−) against the winner (+)"), lineDiff(t[1], t[0]).map(function (l) {
        return h("span", { class: l.op === "+" ? "add" : l.op === "-" ? "del" : "same" }, l.op + " " + l.text + "\n");
      }));
    }, fail);
  }

  /** Shows only the fields the selected action uses (each field's label has class `f-<name>`). */
  function syncFields(form) {
    if (!form) return;
    var action = form.elements.action.value;
    ["to", "in", "via", "replace", "allowTracked"].forEach(function (name) {
      var label = form.querySelector(".f-" + name);
      if (label) label.hidden = !fieldShown(action, name);
    });
  }

  function field(name, label, control) {
    return h("label", { class: "field f-" + name }, [h("span", {}, label), control]);
  }

  function actionForm(entry, override) {
    var targets = [h("option", { value: "personal" }, "Personal (~/.claude/skills)")].concat(state.repos.map(function (r) {
      return h("option", { value: "project:" + r.id, title: r.root }, "Project: " + baseName(r.root));
    }));
    var first = override === "on" ? [["disable", "Disable"], ["enable", "Enable"]] : [["enable", "Enable"], ["disable", "Disable"]];
    var actions = first.concat([ ["move", "Move to another scope"], ["copy", "Copy to another scope"]]);
    return h("form", { class: "card actions", onSubmit: function (ev) {
      ev.preventDefault();
      var f = ev.target;
      var action = f.elements.action.value;
      var body = { action: action, entry: entry.id, allowTracked: f.elements.allowTracked.checked };
      if (action === "move" || action === "copy") {
        var to = f.elements.to.value;
        body.to = to === "personal" ? { scope: "personal" } : { scope: "project", repo: to.slice("project:".length) };
        body.replace = f.elements.replace.checked;
      } else {
        if (f.elements["in"].value) body["in"] = f.elements["in"].value;
        if (action === "disable") body.via = f.elements.via.value;
      }
      planAndConfirm(body, function (notice) { return viewSkill(entry.id, notice); });
    }, onChange: function (ev) { if (ev.target && ev.target.name === "action") syncFields(ev.currentTarget); } }, [
      h("div", { class: "fields" }, [
        field("action", "Action", h("select", { name: "action" }, actions.map(function (a) { return h("option", { value: a[0] }, a[1]); }))),
        field("to", "Destination", h("select", { name: "to" }, targets)),
        field("in", "Settings file", h("select", { name: "in" }, [
          h("option", { value: "" }, entry.repo ? "Default (project)" : "Default (personal)"),
          h("option", { value: "personal" }, "Personal"),
          h("option", { value: "project" }, "Project"),
        ])),
        field("via", "How", h("select", { name: "via" }, [
          h("option", { value: "override" }, "Override in settings (keeps the files)"),
          h("option", { value: "archive" }, "Archive the folder"),
        ])),
      ]),
      h("div", { class: "fields" }, [
        h("label", { class: "check f-replace" }, [h("input", { type: "checkbox", name: "replace" }), "Replace a skill of the same name at the destination"]),
        h("label", { class: "check f-allowTracked" }, [h("input", { type: "checkbox", name: "allowTracked" }), "Allow changing git-tracked files"]),
      ]),
      h("div", { class: "row" }, [
        h("button", { type: "submit", class: "btn primary" }, "Preview changes"),
        h("span", { class: "hint" }, "Nothing is written until you review the plan and apply it."),
      ]),
    ]);
  }

  // ---- plan and confirm ------------------------------------------------------------------------------------------

  function planBox() {
    return document.getElementById("plan") || app;
  }

  /** Plans `body`, shows the plan, applies it on confirm; `refresh(notice)` re-renders the view after an apply. */
  function planAndConfirm(body, refresh) {
    setStatus("Planning…");
    api("POST", "/api/plan", body).then(function (doc) {
      setStatus("");
      var plan = doc.plan;
      mount(document, planBox(), h("div", { class: "card" }, [
        h("div", { class: "head" }, [
          h("h2", {}, "Plan: " + plan.action),
          plan.blocked ? h("span", { class: "badge bad" }, "Blocked") : h("span", { class: "badge accent" }, plan.steps.length + (plan.steps.length === 1 ? " step" : " steps")),
        ]),
        plan.steps.length ? h("ol", { class: "steps" }, plan.steps.map(function (s) { return h("li", {}, stepText(s)); })) : h("p", { class: "muted" }, "Nothing to do."),
        diagList(plan.diagnostics),
        h("div", { class: "row" }, [
          h("button", { type: "button", class: "btn primary", disabled: plan.blocked, onClick: function () { apply(plan, refresh); } }, "Apply"),
          h("button", { type: "button", class: "btn ghost", onClick: function () { mount(document, planBox(), []); } }, "Discard"),
          plan.blocked ? h("span", { class: "hint" }, "Fix the errors above, then preview again.") : h("span", { class: "hint" }, "A backup is taken first; you can restore it from Backups."),
        ]),
      ]));
      planBox().scrollIntoView({ block: "nearest" });
    }, fail);
  }

  function apply(plan, refresh) {
    setStatus("Applying…");
    call("POST", "/api/apply", { planId: plan.id, fingerprint: plan.fingerprint }).then(function (r) {
      var doc = r.doc;
      if (doc && doc.ok) {
        var result = doc.data.result;
        var notice = h("p", { class: "notice" }, result
          ? "Applied " + result.done + (result.done === 1 ? " step" : " steps") + ". Backup run " + result.runId + "."
          : "Nothing to do; nothing was written.");
        setStatus("");
        // Show the state after the change (visibility, override, copies), keeping the notice visible.
        if (refresh) refresh(notice);
        else mount(document, planBox(), notice);
      } else {
        fail(new Error(doc && doc.error ? doc.error.code + ": " + doc.error.message : "HTTP " + r.status));
      }
    }, fail);
  }

  // ---- other views -----------------------------------------------------------------------------------------------

  function viewDoctor() {
    loading();
    api("GET", q("/api/doctor", { repo: state.repo })).then(function (doc) {
      var c = doc.counts;
      show([
        h("div", { class: "head" }, [
          h("h1", {}, "Doctor"),
          h("span", { class: c.error ? "badge bad" : "badge" }, c.error + (c.error === 1 ? " error" : " errors")),
          h("span", { class: c.warning ? "badge warn" : "badge" }, c.warning + (c.warning === 1 ? " warning" : " warnings")),
          h("span", { class: "badge" }, c.info + " info"),
        ]),
        h("p", { class: "sub" }, "Problems in the skills this folder sees: broken frontmatter, duplicates, shadowed names, listing over budget."),
        doc.findings.length ? diagList(doc.findings) : empty("No findings", "Every skill passed the checks."),
      ]);
    }, fail);
  }

  function viewCost(context) {
    loading();
    api("GET", q("/api/cost", { repo: state.repo, context: context })).then(function (doc) {
      var pct = doc.budgetChars > 0 ? Math.round((doc.usedChars / doc.budgetChars) * 100) : 0;
      show([
        h("div", { class: "head" }, [h("h1", {}, "Listing cost"), doc.overBudget ? h("span", { class: "badge bad" }, "Over budget") : null]),
        h("p", { class: "sub" }, "How much of the context window the skill listing takes at the start of every session."),
        h("div", { class: "card" }, [
          h("div", { class: "row" }, [
            h("strong", {}, doc.usedChars + " of " + doc.budgetChars + " chars (" + pct + "%)"),
            h("span", { class: "hint" }, "about " + doc.usedTokens + " tokens" + (doc.budgetEstimated ? "; the budget is an estimate" : "")),
          ]),
          h("progress", { class: doc.overBudget ? "meter over" : "meter", max: String(Math.max(doc.budgetChars, 1)), value: String(Math.min(doc.usedChars, doc.budgetChars)), "aria-label": "Listing budget used" }),
          h("form", { class: "row", onSubmit: function (ev) { ev.preventDefault(); viewCost(ev.target.elements.context.value); } }, [
            h("label", { class: "field" }, [h("span", {}, "Context window (tokens)"), h("input", { name: "context", type: "number", min: "1", value: String(doc.contextTokens) })]),
            h("button", { type: "submit", class: "btn" }, "Recalculate"),
          ]),
        ]),
        doc.lines.length
          ? table(["Name", "Scope", "Visibility", { label: "Chars", cls: "num" }, { label: "Tokens", cls: "num" }], doc.lines.map(function (l) {
            return [l.name, h("span", { class: "badge" }, l.scope), l.visibility, String(l.listingChars) + (l.capped ? " (capped)" : ""), String(l.tokens)];
          }))
          : empty("No listed skills", "Nothing is added to the context."),
      ]);
    }, fail);
  }

  function viewUsage(since) {
    loading();
    api("GET", q("/api/usage", { since: since })).then(function (doc) {
      show([
        h("div", { class: "head" }, [h("h1", {}, "Usage"), h("span", { class: "tag" }, "experimental")]),
        h("p", { class: "sub" }, "How often each skill was invoked, counted from local Claude Code transcripts. Nothing leaves this machine."),
        h("form", { class: "card row", onSubmit: function (ev) { ev.preventDefault(); viewUsage(ev.target.elements.since.value); } }, [
          h("label", { class: "field" }, [h("span", {}, "Since"), h("input", { name: "since", type: "text", value: since, placeholder: "30d or 2026-01-31" })]),
          h("button", { type: "submit", class: "btn" }, "Update"),
          h("span", { class: "hint" }, doc.filesRead + " transcript files, " + doc.linesRead + " lines read, " + doc.linesSkipped + " skipped"),
        ]),
        doc.rows.length
          ? table(["Skill", { label: "Uses", cls: "num" }, { label: "Sessions", cls: "num" }, "Last used"], doc.rows.map(function (r) {
            return [r.name, String(r.count), String(r.sessions), fmtDate(r.lastUsed)];
          }))
          : empty("No skill use recorded", "No transcript in this period mentions a skill."),
        h("h2", {}, "Not used in this period"),
        doc.unused.length
          ? h("p", { class: "badges" }, doc.unused.map(function (n) { return h("span", { class: "badge" }, n); }))
          : h("p", { class: "muted" }, "Every skill was used."),
      ]);
    }, fail);
  }

  function viewRuns(notice) {
    if (!notice) loading();
    return api("GET", "/api/runs").then(function (doc) {
      show([
        h("div", { class: "head" }, [h("h1", {}, ["Backups ", h("span", { class: "count" }, String(doc.runs.length))])]),
        h("p", { class: "sub" }, "Every change takes a backup first. Restoring one puts the files and settings back as they were."),
        doc.runs.length
          ? table([{ label: "Started", cls: "nowrap" }, { label: "Action", cls: "nowrap" }, "State", { label: "Size", cls: "num" }, "Run", { label: "", cls: "actions" }], doc.runs.map(function (r) {
            return [
              fmtDate(r.startedAt),
              r.action,
              h("span", { class: r.state === "done" ? "badge ok" : "badge" }, r.state),
              fmtBytes(r.bytes),
              h("span", { class: "mono muted" }, r.runId),
              h("button", { type: "button", class: "btn small", onClick: function () { planAndConfirm({ action: "restore", runId: r.runId }, viewRuns); } }, "Restore"),
            ];
          }))
          : empty("No backups yet", "The first change you apply, here or with `rulecast skills`, creates one."),
        h("div", { id: "plan" }),
      ]);
      if (notice) mount(document, planBox(), notice);
    }, fail);
  }

  // ---- start -----------------------------------------------------------------------------------------------------

  function start() {
    var code = window.location.hash.slice(1);
    window.history.replaceState(null, "", "/");
    stopBtn.addEventListener("click", function () {
      call("POST", "/api/shutdown", {}).then(function () {
        state.stopped = true;
        state.token = null;
        bare("The server has stopped", ["You can close this tab. Run `rulecast ui` to start it again."]);
      }, fail);
    });
    repoSel.addEventListener("change", function () {
      state.repo = repoSel.value || null;
      syncRepoPath();
      route();
    });
    if (!/^[0-9a-f]+$/.test(code)) {
      bare("Open the link from your terminal", ["`rulecast ui` prints a link with a one-time code. A reloaded or copied page has no code; run `rulecast ui` again."]);
      return;
    }
    fetch("/api/session", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code: code }), cache: "no-store", credentials: "omit" })
      .then(function (r) { return r.json(); })
      .then(function (doc) {
        if (!doc.ok) return Promise.reject(new Error(doc.error.code + ": " + doc.error.message));
        state.token = doc.data.token;
        return api("GET", "/api/repos");
      })
      .then(function (data) {
        state.repos = data.repos;
        state.repo = data.current;
        renderRepos();
        renderTabs();
        route();
      }, fail);
  }

  start();
})(typeof globalThis !== "undefined" ? globalThis : this);
