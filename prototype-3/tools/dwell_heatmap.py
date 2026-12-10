#!/usr/bin/env python3
"""이미지별 체류 기록(dwell) → 히트맵 · 요약표

입력: /admin/export 또는 /admin/export-cohort 로 내려받은 JSON
출력(OUT 폴더):
  dwell_by_node.csv      탐색(session)·이미지별 마우스 체류(h) · 패널 체류(p) · 시선 체류(g, 웹캠) 합계와 방문 횟수, 마지막 판단
  judgment_context.csv   판단마다 직전 WINDOW초 동안 들여다본 이미지들(마우스 기준 / 시선 기준, 비교 여부 확인용)
  heatmap_<session>.html       이미지(행) × 시간(열) 마우스·패널 체류 히트맵, 판단 시점 표시
  heatmap_gaze_<session>.html  같은 형식의 시선 체류 히트맵(대화창·캔버스 빈 곳 포함)
  gaze_quality.csv       시선 보정 기록(검증 오차 px). 오차가 큰 탐색은 시선 분석에서 빼거나 따로 본다
  mouse_gaze_agreement.csv 탐색별 이미지 단위 마우스 체류와 시선 체류의 순위 상관(Spearman)

사용:  python3 dwell_heatmap.py export.json OUT [--bin 30] [--window 60]

해석 주의: 마우스 위치는 시선이 아니다. '마우스 기반 탐색 지표'로만 쓴다.
          웹캠 시선은 오차가 크다(gaze_quality.csv). 이미지 단위(AOI)로만 해석하고, 픽셀 위치로 해석하지 않는다.
          캔버스 밖(Claude 대화창 · Vizcom)에서 한 일은 기록되지 않는다.
표준 라이브러리만 쓴다.
"""
import argparse, csv, html, json, os
from collections import defaultdict
from datetime import datetime


def ms(iso):
    return int(datetime.fromisoformat(iso.replace("Z", "+00:00")).timestamp() * 1000)


def load(path):
    with open(path, encoding="utf-8") as f:
        d = json.load(f)
    sessions = {s["id"]: s for s in d.get("sessions", [])}
    labels = {}  # node/idea id -> 화면 이름(A, B, 메모1 …)
    order = defaultdict(list)  # session -> [(created, id)]
    for n in d.get("nodes", []):
        labels[n["id"]] = n.get("letter") or n["id"][:6]
        order[n["session_id"]].append((n["created_at"], n["id"]))
    for i in d.get("ideas", []):
        labels[i["id"]] = f"{'정리' if i.get('kind') == 'summary' else '메모'}{i.get('num', '')}"
        order[i["session_id"]].append((i["created_at"], i["id"]))
    labels["_chat"] = "대화창"; labels["_canvas"] = "캔버스 빈 곳"
    segs = defaultdict(list)  # session -> [(start_ms, dur_ms, node, kind)]
    cal = []  # (session, created_at, payload)
    for e in d.get("events", []):
        if e.get("type") == "gaze_cal":
            cal.append((e.get("session_id"), e.get("code"), e["created_at"], json.loads(e.get("payload") or "{}")))
            continue
        if e.get("type") != "dwell" or not e.get("session_id"):
            continue
        p = json.loads(e.get("payload") or "{}")
        off = ms(e["created_at"]) - p["sent"] if p.get("sent") else 0  # 화면 시계 → 서버 시계
        for s in p.get("segs", []):
            segs[e["session_id"]].append((s["t"] + off, s["d"], s["n"], s["k"]))
    judg = defaultdict(list)  # session -> [(ms, node, label, author)]
    for j in d.get("node_judgments", []):
        judg[j["session_id"]].append((ms(j["created_at"]), j["node_id"], j["label"], j.get("author", "")))
    for v in judg.values():
        v.sort()
    return sessions, labels, order, segs, judg, cal


def overlap(a0, a1, b0, b1):
    return max(0, min(a1, b1) - max(a0, b0))


def color(f):
    # 0 → 흰색, 1 → 남색(#263D5B)
    f = max(0.0, min(1.0, f))
    r = round(255 + (38 - 255) * f); g = round(255 + (61 - 255) * f); b = round(255 + (91 - 255) * f)
    return f"rgb({r},{g},{b})"


def heatmap_html(sid, sess, labels, rows, segs, judg, bin_s, what="마우스 + 패널"):
    t0 = min(s[0] for s in segs); t1 = max(s[0] + s[1] for s in segs)
    for t, *_ in judg:
        t0, t1 = min(t0, t), max(t1, t)
    B = bin_s * 1000
    nb = max(1, (t1 - t0) // B + 1)
    grid = {r: [0] * nb for r in rows}
    for st, du, n, _k in segs:
        if n not in grid:
            continue
        for b in range((st - t0) // B, (st + du - t0) // B + 1):
            if 0 <= b < nb:
                grid[n][b] += overlap(st, st + du, t0 + b * B, t0 + (b + 1) * B)
    CW, RH, LW, TH = 22, 28, 80, 40
    W, H = LW + nb * CW + 20, TH + len(rows) * RH + 60
    out = [f'<svg xmlns="http://www.w3.org/2000/svg" width="{W}" height="{H}" font-family="sans-serif" font-size="12">']
    for i in range(0, nb, max(1, 120 // bin_s)):
        out.append(f'<text x="{LW + i * CW}" y="{TH - 10}" fill="#62626C">{i * bin_s // 60}분</text>')
    rix = {r: k for k, r in enumerate(rows)}
    for r in rows:
        y = TH + rix[r] * RH
        out.append(f'<text x="{LW - 8}" y="{y + RH * 0.65}" text-anchor="end">{html.escape(labels.get(r, r[:6]))}</text>')
        for b, v in enumerate(grid[r]):
            out.append(f'<rect x="{LW + b * CW}" y="{y}" width="{CW - 1}" height="{RH - 1}" fill="{color(v / B)}"><title>{v / 1000:.1f}초</title></rect>')
    for t, n, lab, au in judg:
        if n not in rix:
            continue
        x = LW + ((t - t0) // B) * CW + CW / 2; y = TH + rix[n] * RH + RH / 2
        out.append(f'<circle cx="{x}" cy="{y}" r="6" fill="#E8833A" stroke="#fff" stroke-width="1.5"><title>{html.escape(lab)} ({html.escape(au)})</title></circle>')
    ly = TH + len(rows) * RH + 24
    out.append(f'<text x="{LW}" y="{ly}" fill="#62626C">칸 = {bin_s}초 · 진할수록 그 구간에 오래 머묾({what}) · 주황 점 = 판단 기록 시점</text>')
    out.append("</svg>")
    title = html.escape(f"{sid} · {sess.get('code', '')} · {sess.get('intent') or ''}")
    return f'<!doctype html><meta charset="utf-8"><title>체류 히트맵 {sid}</title><body style="font-family:sans-serif;margin:24px"><h3>{title}</h3>{"".join(out)}<p style="color:#62626C;font-size:12px">{"웹캠 시선 추정(오차 있음, 이미지 단위로만 해석). 화면 밖(Vizcom 등)은 포함되지 않음." if what == "시선" else "마우스 위치는 시선이 아니며, 캔버스 밖(대화창 · Vizcom) 활동은 포함되지 않음."}</p></body>'


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("export"); ap.add_argument("out")
    ap.add_argument("--bin", type=int, default=30, help="히트맵 한 칸의 길이(초)")
    ap.add_argument("--window", type=int, default=60, help="판단 직전 몇 초를 볼지")
    a = ap.parse_args()
    os.makedirs(a.out, exist_ok=True)
    sessions, labels, order, segs, judg, cal = load(a.export)
    MOUSE, GAZE = ("h", "p"), ("g",)
    code_of = lambda sid: sessions.get(sid, {}).get("code", "")

    with open(os.path.join(a.out, "dwell_by_node.csv"), "w", newline="", encoding="utf-8-sig") as f:
        w = csv.writer(f)
        w.writerow(["session", "code", "item", "hover_sec", "panel_sec", "mouse_total_sec", "gaze_sec", "mouse_visits", "gaze_visits", "last_judgment"])
        for sid, ss in segs.items():
            agg = defaultdict(lambda: {"h": 0, "p": 0, "g": 0, "vm": 0, "vg": 0})
            for _st, du, n, k in ss:
                agg[n][k] += du; agg[n]["vg" if k == "g" else "vm"] += 1
            last = {n: lab for _t, n, lab, _a in judg.get(sid, [])}
            for n, v in sorted(agg.items(), key=lambda x: -(x[1]["h"] + x[1]["p"] + x[1]["g"])):
                w.writerow([sid, code_of(sid), labels.get(n, n), round(v["h"] / 1000, 1), round(v["p"] / 1000, 1), round((v["h"] + v["p"]) / 1000, 1),
                            round(v["g"] / 1000, 1), v["vm"], v["vg"], last.get(n, "")])

    W = a.window * 1000
    def seen_before(ss, kinds, t):
        seen = defaultdict(int)
        for st, du, m, k in ss:
            if k in kinds and not m.startswith("_"):
                o = overlap(st, st + du, t - W, t)
                if o: seen[m] += o
        return sorted(seen.items(), key=lambda x: -x[1])
    with open(os.path.join(a.out, "judgment_context.csv"), "w", newline="", encoding="utf-8-sig") as f:
        w = csv.writer(f)
        w.writerow(["session", "judged_item", "label", "author", "time",
                    f"mouse_viewed_in_{a.window}s", "mouse_n_items_1s+", "mouse_judged_item_sec", "mouse_compared_before",
                    f"gaze_viewed_in_{a.window}s", "gaze_n_items_1s+", "gaze_judged_item_sec", "gaze_compared_before"])
        for sid, js in judg.items():
            ss = segs.get(sid, [])
            has_g = any(k == "g" for *_x, k in ss)
            for t, n, lab, au in js:
                row = [sid, labels.get(n, n), lab, au, datetime.fromtimestamp(t / 1000).isoformat(timespec="seconds")]
                for kinds, present in ((MOUSE, True), (GAZE, has_g)):
                    if not present:
                        row += ["", "", "", ""]; continue
                    viewed = seen_before(ss, kinds, t)
                    many = [m for m, v in viewed if v >= 1000]
                    row += [" ".join(f"{labels.get(m, m)}:{v / 1000:.1f}s" for m, v in viewed), len(many),
                            round(dict(viewed).get(n, 0) / 1000, 1), "예" if any(m != n for m in many) else "아니오"]
                w.writerow(row)

    with open(os.path.join(a.out, "gaze_quality.csv"), "w", newline="", encoding="utf-8-sig") as f:
        w = csv.writer(f)
        w.writerow(["session", "code", "time", "error_px", "screen_w", "screen_h", "error_pct_of_diagonal", "reused_saved_calibration"])
        for sid, code, t, p in cal:
            acc = p.get("acc"); diag = (p.get("w", 0) ** 2 + p.get("h", 0) ** 2) ** 0.5
            w.writerow([sid or "", code or "", t, "" if acc is None else acc, p.get("w", ""), p.get("h", ""),
                        "" if acc is None or not diag else round(100 * acc / diag, 1), "예" if p.get("reuse") else "아니오"])

    def ranks(xs):
        o = sorted(range(len(xs)), key=lambda i: xs[i]); r = [0.0] * len(xs); i = 0
        while i < len(o):
            j = i
            while j + 1 < len(o) and xs[o[j + 1]] == xs[o[i]]: j += 1
            for k in range(i, j + 1): r[o[k]] = (i + j) / 2
            i = j + 1
        return r
    with open(os.path.join(a.out, "mouse_gaze_agreement.csv"), "w", newline="", encoding="utf-8-sig") as f:
        w = csv.writer(f)
        w.writerow(["session", "code", "n_items", "spearman_rho", "note"])
        for sid, ss in segs.items():
            if not any(k == "g" for *_x, k in ss):
                continue
            m, g = defaultdict(int), defaultdict(int)
            for _st, du, n, k in ss:
                if n.startswith("_"): continue
                (g if k == "g" else m)[n] += du
            items = sorted(set(m) | set(g))
            if len(items) < 3:
                w.writerow([sid, code_of(sid), len(items), "", "이미지 3개 미만"]); continue
            rm, rg = ranks([m[i] for i in items]), ranks([g[i] for i in items])
            mm, mg = sum(rm) / len(rm), sum(rg) / len(rg)
            num = sum((x - mm) * (y - mg) for x, y in zip(rm, rg))
            den = (sum((x - mm) ** 2 for x in rm) * sum((y - mg) ** 2 for y in rg)) ** 0.5
            w.writerow([sid, code_of(sid), len(items), round(num / den, 3) if den else "", "" if den else "한쪽 값이 모두 같음"])

    made = 0
    for sid, ss in segs.items():
        if not ss:
            continue
        base = [i for _c, i in sorted(order.get(sid, []))]
        for kinds, fname, what in ((MOUSE, f"heatmap_{sid}.html", "마우스 + 패널"), (GAZE, f"heatmap_gaze_{sid}.html", "시선")):
            part = [x for x in ss if x[3] in kinds]
            if not part:
                continue
            rows = base + sorted({x[2] for x in part} - set(base))  # 지워진 항목, 대화창 등
            with open(os.path.join(a.out, fname), "w", encoding="utf-8") as f:
                f.write(heatmap_html(sid, sessions.get(sid, {}), labels, rows, part, judg.get(sid, []), a.bin, what))
            made += 1
    print(f"탐색 {len(segs)}개 · 히트맵 {made}개 · 시선 보정 기록 {len(cal)}개 → {a.out}")


if __name__ == "__main__":
    main()
