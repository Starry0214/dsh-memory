import fs from "node:fs";
import path from "node:path";
import { portablePath } from "./config.mjs";

export function normCwd(p) {
  return portablePath(String(p == null ? "" : p).trim())
    .replace(/\/+$/, "")
    .toLowerCase();
}

export function readProjectIndex(memoryRoot) {
  try {
    const file = path.join(memoryRoot, "projects", "_index.json");
    if (!fs.existsSync(file)) return { version: 1, projects: [] };
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    return {
      version: Number(parsed?.version || 1),
      projects: Array.isArray(parsed?.projects) ? parsed.projects : [],
    };
  } catch {
    return { version: 1, projects: [] };
  }
}

function readProjectMarker(markerFile) {
  try {
    if (!fs.existsSync(markerFile)) return null;
    const raw = JSON.parse(fs.readFileSync(markerFile, "utf8"));
    if (!raw || typeof raw !== "object") return { bad: true };
    if (raw.skip === true) return { skip: true };
    if (!raw.key) return { bad: true };
    return { key: String(raw.key) };
  } catch {
    return { bad: true };
  }
}

export function findProjectMarker(cwd) {
  try {
    let dir = portablePath(String(cwd || "")).replace(/\/+$/, "");
    while (dir && dir.length >= 4) {
      const m = readProjectMarker(`${dir}/~dsh/project.json`);
      if (m && !m.skip) return m;
      const par = dir.replace(/\/[^/]*$/, "");
      if (par === dir) break;
      dir = par;
    }
  } catch {
    // ignore walk errors
  }
  return null;
}

function pathSegmentCount(normPath) {
  if (!normPath) return 0;
  const cleaned = normPath.replace(/^[a-z]:\/?/i, "");
  return cleaned.split("/").filter(Boolean).length;
}

/**
 * Match current cwd against projects/_index.json + ~dsh/project.json marker.
 * Uses strict containment (nc.includes(nw)) to prevent C:\ or Desktop false hits.
 * Includes a safe basename fallback (>=2 path segments) for moved workspaces.
 */
export function matchProjectByCwd(cwd, memoryRoot) {
  const nc = normCwd(cwd);
  const idx = readProjectIndex(memoryRoot);
  const hits = [];
  const staleHits = [];

  if (nc) {
    for (const pr of idx.projects) {
      if (!pr || !Array.isArray(pr.workdirs)) continue;
      let matched = false;
      for (const w of pr.workdirs) {
        const nw = normCwd(w);
        if (nw && (nc === nw || nc.startsWith(nw + "/"))) {
          matched = true;
          break;
        }
      }
      if (!matched) continue;
      if (pr.stale) staleHits.push(pr);
      else hits.push(pr);
    }
  }

  const marker = findProjectMarker(cwd);
  const meta = { markerKey: "", markerStale: false, markerBad: false, markerConflict: false, via: "" };
  if (marker && marker.key) {
    meta.markerKey = String(marker.key);
    const mpr = idx.projects.find((p) => p && p.key === marker.key);
    if (mpr) {
      const bucket = mpr.stale ? staleHits : hits;
      const pos = bucket.indexOf(mpr);
      if (pos >= 0) {
        bucket.splice(pos, 1);
        bucket.unshift(mpr);
        meta.via = "workdir+marker";
      } else if (hits.length > 0 || staleHits.length > 0) {
        meta.markerConflict = true;
        meta.via = "workdir";
      } else {
        bucket.unshift(mpr);
        meta.via = "marker";
      }
    } else {
      meta.markerStale = true;
    }
  } else if (marker && marker.bad) {
    meta.markerBad = true;
  }

  // Basename fallback when moved across drives/roots (only if >=2 directory segments & no prior hits)
  if (hits.length === 0 && staleHits.length === 0 && nc && pathSegmentCount(nc) >= 2) {
    const base = path.posix.basename(nc);
    if (base && base.length >= 2) {
      const candidates = [];
      for (const pr of idx.projects) {
        if (!pr) continue;
        const aliases = Array.isArray(pr.aliases) ? pr.aliases : [];
        const names = [pr.key, pr.display, ...aliases]
          .map((x) => String(x || "").trim().toLowerCase())
          .filter(Boolean);
        if (names.includes(base)) {
          const score =
            (aliases.some((a) => String(a || "").trim().toLowerCase() === base) ? 2 : 1) +
            (Array.isArray(pr.workdirs) && pr.workdirs.length > 0 ? 2 : 0) +
            (pr.stale ? 0 : 1);
          candidates.push({ pr, score });
        }
      }
      if (candidates.length > 0) {
        candidates.sort((a, b) => b.score - a.score);
        const best = candidates[0].pr;
        if (best.stale) staleHits.push(best);
        else hits.push(best);
        meta.via = "basename";
      }
    }
  }

  if (!meta.via && (hits.length || staleHits.length)) meta.via = "workdir";
  return { hits, staleHits, index: idx, marker: meta };
}

function normTopicStr(s) {
  return String(s == null ? "" : s)
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\s_\-·・,，.。:：/\\()（）\[\]【】]/g, "");
}

/**
 * Load project-level memory slice (<= maxChars, default 2000).
 * Priority 1: matching topic in shared mem.db; Priority 2: read-only fallback to projects/<pr.file>.
 */
export function loadProjectSlice(store, projectEntry, memoryRoot, sliceFn, maxChars = 2000) {
  if (!projectEntry) return "";
  const sliceText = (txt, label) => {
    if (!txt || !String(txt).trim()) return "";
    if (typeof sliceFn === "function") return sliceFn(txt, maxChars, label);
    return txt.length > maxChars ? txt.slice(0, maxChars) : txt;
  };

  if (store && typeof store.topics === "function") {
    try {
      const rows = store.topics() || [];
      const targetSrc = projectEntry.file ? `projects/${projectEntry.file}`.toLowerCase() : "";
      const wantNorms = new Set(
        [
          projectEntry.key,
          projectEntry.display,
          `项目：${projectEntry.key}`,
          `项目:${projectEntry.key}`,
          ...(Array.isArray(projectEntry.aliases) ? projectEntry.aliases : []),
        ]
          .map(normTopicStr)
          .filter(Boolean)
      );

      let matched = null;
      // 1a. Exact name/alias match in DB
      for (const t of rows) {
        if (!t || t.state === "archived" || t.mergedInto) continue;
        if (wantNorms.has(normTopicStr(t.name))) {
          matched = t;
          break;
        }
      }

      // 1b. Topic whose sentences carry src === projects/<file>
      if (!matched && targetSrc && store.be && typeof store.be.listSentencesByTopic === "function") {
        // Quick lightweight scan using triggers or topic name containment first
        for (const t of rows) {
          if (!t || t.state === "archived" || t.mergedInto) continue;
          const tn = normTopicStr(t.name);
          const keyN = normTopicStr(projectEntry.key);
          if (keyN.length >= 4 && tn.includes(keyN)) {
            const rt = store.readTopic(t.id);
            const hasSrc = (rt.sentences || []).some((s) => String(s.src || "").toLowerCase() === targetSrc);
            if (hasSrc) {
              matched = t;
              break;
            }
          }
        }
      }

      if (matched) {
        const rt = store.readTopic(matched.id);
        const sents = (rt && rt.sentences) || [];
        if (sents.length) {
          const rawBody = sents.map((s) => `- ${s.text}`).join("\n");
          const sliced = sliceText(rawBody, `topic:${matched.id}`);
          if (sliced) return sliced;
        }
      }
    } catch {
      // fall through to md fallback
    }
  }

  // Priority 2: read-only fallback to projects/<file>
  if (projectEntry.file && memoryRoot) {
    try {
      const fullPath = path.join(memoryRoot, "projects", projectEntry.file);
      if (fs.existsSync(fullPath)) {
        const raw = fs.readFileSync(fullPath, "utf8").trim();
        if (raw) return sliceText(raw, `projects/${projectEntry.file}`);
      }
    } catch {
      // ignore read failure
    }
  }

  return "";
}
