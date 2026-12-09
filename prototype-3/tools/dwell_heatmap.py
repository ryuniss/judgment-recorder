#!/usr/bin/env python3
"""이미지별 체류 기록(dwell) → 히트맵 · 요약표

입력: /admin/export 또는 /admin/export-cohort 로 내려받은 JSON
출력(OUT 폴더):
  dwell_by_node.csv      탐색(session)·이미지별 마우스 체류(h) · 패널 체류(p) 합계와 방문 횟수, 마지막 판단
  judgment_context.csv   판단마다 직전 WINDOW초 동안 들여다본 이미지들(비교 여부 확인용)
  heatmap_<session>.html 이미지(행) × 시간(열) 체류 히트맵, 판단 시점 표시

사용:  python3 dwell_heatmap.py export.json OUT [--bin 30] [--window 60]

해석 주의: 마우스 위치는 시선이 아니다. '마우스 기반 탐색 지표'로만 쓴다.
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
    segs = defaultdict(list)  # session -> [(start_ms, dur_ms, node, kind)]
    for e in d.get("events", []):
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
    return sessions, labels, order, segs, judg


def overlap(a0, a1, b0, b1):
    return max(0, min(a1, b1) - max(a0, b0))


def color(f):
    # 0 → 흰색, 1 → 남색(#263D5B)
    f = max(0.0, min(1.0, f))
    r = round(255 + (38 - 255) * f); g = round(255 + (61 - 255) * f); b = round(255 + (91 - 255) * f)
    return f"rgb({r},{g},{b})"


def heatmap_html(sid, sess, labels, rows, segs, judg, bin_s):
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
    out.append(f'<text x="{LW}" y="{ly}" fill="#62626C">칸 = {bin_s}초 · 진할수록 그 구간에 오래 머묾(마우스 + 패널) · 주황 점 = 판단 기록 시점</text>')
    out.append("</svg>")
    title = html.escape(f"{sid} · {sess.get('code', '')} · {sess.get('intent') or ''}")
    return f'<!doctype html><meta charset="utf-8"><title>체류 히트맵 {sid}</title><body style="font-family:sans-serif;margin:24px"><h3>{title}</h3>{"".join(out)}<p style="color:#62626C;font-size:12px">마우스 위치는 시선이 아니며, 캔버스 밖(대화창 · Vizcom) 활동은 포함되지 않음.</p></body>'


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("export"); ap.add_argument("out")
    ap.add_argument("--bin", type=int, default=30, help="히트맵 한 칸의 길이(초)")
    ap.add_argument("--window", type=int, default=60, help="판단 직전 몇 초를 볼지")
    a = ap.parse_args()
    os.makedirs(a.out, exist_ok=True)
    sessions, labels, order, segs, judg = load(a.export)

    with open(os.path.join(a.out, "dwell_by_node.csv"), "w", newline="", encoding="utf-8-sig") as f:
        w = csv.writer(f)
        w.writerow(["session", "code", "item", "hover_sec", "panel_sec", "total_sec", "visits", "last_judgment"])
        for sid, ss in segs.items():
            agg = defaultdict(lambda: [0, 0, 0])
            for _st, du, n, k in ss:
                agg[n][0 if k == "h" else 1] += du; agg[n][2] += 1
            last = {n: lab for _t, n, lab, _a in judg.get(sid, [])}
            for n, (h, p, v) in sorted(agg.items(), key=lambda x: -(x[1][0] + x[1][1])):
                w.writerow([sid, sessions.get(sid, {}).get("code", ""), labels.get(n, n), round(h / 1000, 1), round(p / 1000, 1), round((h + p) / 1000, 1), v, last.get(n, "")])

    W = a.window * 1000
    with open(os.path.join(a.out, "judgment_context.csv"), "w", newline="", encoding="utf-8-sig") as f:
        w = csv.writer(f)
        w.writerow(["session", "judged_item", "label", "author", "time", f"viewed_in_{a.window}s", "n_items_viewed_1s+", "judged_item_sec", "compared_before"])
        for sid, js in judg.items():
            ss = segs.get(sid, [])
            for t, n, lab, au in js:
                seen = defaultdict(int)
                for st, du, m, _k in ss:
                    o = overlap(st, st + du, t - W, t)
                    if o: seen[m] += o
                viewed = sorted(seen.items(), key=lambda x: -x[1])
                many = [m for m, v in viewed if v >= 1000]
                w.writerow([sid, labels.get(n, n), lab, au, datetime.fromtimestamp(t / 1000).isoformat(timespec="seconds"),
                            " ".join(f"{labels.get(m, m)}:{v / 1000:.1f}s" for m, v in viewed), len(many),
                            round(seen.get(n, 0) / 1000, 1), "예" if len([m for m in many if m != n]) >= 1 else "아니오"])

    made = 0
    for sid, ss in segs.items():
        if not ss:
            continue
        rows = [i for _c, i in sorted(order.get(sid, []))]
        rows += sorted({s[2] for s in ss} - set(rows))  # 지워진 항목 등
        with open(os.path.join(a.out, f"heatmap_{sid}.html"), "w", encoding="utf-8") as f:
            f.write(heatmap_html(sid, sessions.get(sid, {}), labels, rows, ss, judg.get(sid, []), a.bin))
        made += 1
    print(f"탐색 {len(segs)}개 · 히트맵 {made}개 → {a.out}")


if __name__ == "__main__":
    main()
