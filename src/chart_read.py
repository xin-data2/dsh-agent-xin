#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""从折线图/曲线图图片中提取曲线并逐点比较高低。
用法: python3 chart_read.py <image_path>
输出: 文本报告（曲线颜色/图例标签、坐标轴刻度、每个 x 值处各曲线数值与高低比较）
"""
import sys
import re
import colorsys
import numpy as np
from PIL import Image

try:
    from rapidocr_onnxruntime import RapidOCR
except Exception:
    RapidOCR = None


def color_name(r, g, b):
    h, s, v = colorsys.rgb_to_hsv(r / 255.0, g / 255.0, b / 255.0)
    deg = h * 360
    if deg < 15 or deg >= 345:
        return '红色'
    if deg < 45:
        return '橙色'
    if deg < 70:
        return '黄色'
    if deg < 160:
        return '绿色'
    if deg < 200:
        return '青色'
    if deg < 255:
        return '蓝色'
    if deg < 290:
        return '紫色'
    if deg < 345:
        return '品红/粉色'
    return '未知色'


def hue_bins(arr):
    """返回每个像素的 hue(0-360)、饱和度(0-1)、明度(0-1)"""
    f = arr.astype(np.float32) / 255.0
    mx = f.max(axis=2)
    mn = f.min(axis=2)
    d = mx - mn
    r, g, b = f[:, :, 0], f[:, :, 1], f[:, :, 2]
    h = np.zeros_like(mx)
    nz = d > 1e-6
    idx = nz & (mx == r)
    h[idx] = ((g[idx] - b[idx]) / d[idx]) % 6
    idx = nz & (mx == g)
    h[idx] = (b[idx] - r[idx]) / d[idx] + 2
    idx = nz & (mx == b)
    h[idx] = (r[idx] - g[idx]) / d[idx] + 4
    h = (h * 60.0) % 360.0
    s = np.where(mx > 1e-6, d / mx, 0.0)
    return h, s, mx


def components(mask):
    """4-邻域连通域，返回 [(size, bbox(x0,y0,x1,y1), [(x,y)...])]"""
    ys, xs = np.nonzero(mask)
    pts = set(zip(xs.tolist(), ys.tolist()))
    comps = []
    seen = set()
    H, W = mask.shape
    for p in list(pts):
        if p in seen:
            continue
        stack = [p]
        seen.add(p)
        pix = []
        x0 = x1 = p[0]
        y0 = y1 = p[1]
        while stack:
            x, y = stack.pop()
            pix.append((x, y))
            if x < x0: x0 = x
            if x > x1: x1 = x
            if y < y0: y0 = y
            if y > y1: y1 = y
            for nx, ny in ((x + 1, y), (x - 1, y), (x, y + 1), (x, y - 1)):
                q = (nx, ny)
                if q in pts and q not in seen:
                    seen.add(q)
                    stack.append(q)
        comps.append((len(pix), (x0, y0, x1, y1), pix))
    comps.sort(key=lambda c: -c[0])
    return comps


def group_centers(vals, gap=2):
    vals = sorted(vals)
    out = []
    cur = [vals[0]] if vals else []
    for v in vals[1:]:
        if v - cur[-1] <= gap:
            cur.append(v)
        else:
            out.append(sum(cur) / len(cur))
            cur = [v]
    if cur:
        out.append(sum(cur) / len(cur))
    return out


def main():
    path = sys.argv[1]
    im = Image.open(path).convert('RGB')
    W, H = im.size
    arr = np.asarray(im).astype(np.int16)
    sat = arr.max(axis=2) - arr.min(axis=2)
    h, s, v = hue_bins(arr)
    colored = (sat >= 60) & (s >= 0.25) & (v >= 0.15)

    # 聚类颜色（按 30° 色相分箱，合并相邻满足计数的箱）
    bins = np.floor(h / 30.0).astype(int) % 12
    counts = {b: int((colored & (bins == b)).sum()) for b in range(12)}
    if not counts:
        print('未检测到彩色曲线')
        return
    maxc = max(counts.values())
    if maxc < 40:
        print('未检测到明显的彩色曲线（可能是普通照片/截图）')
        return
    keep_bins = [b for b in range(12) if counts[b] >= max(40, 0.18 * maxc)]
    # 合并相邻箱为颜色组
    used = set()
    color_groups = []
    for b in keep_bins:
        if b in used:
            continue
        grp = {b}
        used.add(b)
        changed = True
        while changed:
            changed = False
            for nb in list(grp):
                for cand in ((nb + 1) % 12, (nb - 1) % 12):
                    if cand in keep_bins and cand not in used:
                        used.add(cand)
                        grp.add(cand)
                        changed = True
        mask = np.zeros_like(colored)
        for g in grp:
            mask |= colored & (bins == g)
        if mask.sum() >= 50:
            color_groups.append((mask, grp))

    # OCR 一次，用于刻度值 & 图例标签
    ocr_items = []
    if RapidOCR is not None:
        try:
            ocr = RapidOCR()
            res, _ = ocr(path)
            for box, text, score in (res or []):
                xs = [p[0] for p in box]
                ys = [p[1] for p in box]
                ocr_items.append({
                    'cx': (min(xs) + max(xs)) / 2.0,
                    'cy': (min(ys) + max(ys)) / 2.0,
                    'x0': min(xs), 'x1': max(xs), 'y0': min(ys), 'y1': max(ys),
                    'text': str(text).strip(),
                })
        except Exception:
            ocr_items = []

    # 坐标轴：找最长的水平/垂直深色线
    dark = (arr.max(axis=2) < 145) & (arr.min(axis=2) < 145)
    col_cnt = dark.sum(axis=0)
    row_cnt = dark.sum(axis=1)
    left = int(np.argmax(col_cnt[: max(1, int(W * 0.45))]))
    bottom = int(np.argmax(row_cnt[int(H * 0.45):]) + int(H * 0.45))
    has_axis = col_cnt[left] >= H * 0.35 and row_cnt[bottom] >= W * 0.35
    if not has_axis:
        # 退化：用彩色像素范围当作绘图区
        ys, xs = np.nonzero(colored)
        x0, x1, y0, y1 = int(xs.min()), int(xs.max()), int(ys.min()), int(ys.max())
    else:
        dxs = np.nonzero(dark[bottom])[0]
        dys = np.nonzero(dark[:, left])[0]
        x0, x1 = int(dxs.min()), int(dxs.max())
        y0, y1 = int(dys.min()), int(dys.max())

    # 刻度线位置
    xtick_px = []
    if has_axis:
        band = dark[bottom + 2: bottom + 8, :]
        cols = np.nonzero(band.sum(axis=0) >= 2)[0]
        cols = cols[(cols >= x0 - 4) & (cols <= x1 + 4)]
        xtick_px = group_centers(cols.tolist())
        bandy = dark[:, max(0, left - 7): max(1, left - 1)]
        rows = np.nonzero(bandy.sum(axis=1) >= 2)[0]
        rows = rows[(rows >= y0 - 4) & (rows <= y1 + 4)]
        ytick_px = group_centers(rows.tolist())
    else:
        ytick_px = []

    def parse_num(t):
        t = t.replace(',', '').replace('，', '').strip()
        m = re.match(r'^-?\d+(?:\.\d+)?$', t)
        return float(t) if m else None

    # x 刻度值（OCR 标签与刻度中心匹配）
    xpairs = []
    if xtick_px:
        spacing = (xtick_px[-1] - xtick_px[0]) / max(1, len(xtick_px) - 1) if len(xtick_px) > 1 else 30
        tol = max(10.0, spacing * 0.35)
        for tx in xtick_px:
            best = None
            for it in ocr_items:
                if it['cy'] <= bottom + 1:
                    continue
                if abs(it['cx'] - tx) <= tol:
                    val = parse_num(it['text'])
                    if val is not None and (best is None or abs(it['cx'] - tx) < abs(best[0] - tx)):
                        best = (it['cx'], val)
            if best:
                xpairs.append((tx, best[1]))
    ypairs = []
    if ytick_px:
        spacing = (ytick_px[-1] - ytick_px[0]) / max(1, len(ytick_px) - 1)
        tol = max(8.0, spacing * 0.4)
        for ty in ytick_px:
            best = None
            for it in ocr_items:
                if it['cx'] >= left - 1:
                    continue
                if abs(it['cy'] - ty) <= tol:
                    val = parse_num(it['text'])
                    if val is not None and (best is None or abs(it['cy'] - ty) < abs(best[0] - ty)):
                        best = (it['cy'], val)
            if best:
                ypairs.append((ty, best[1]))

    x_a = x_b = None
    if len(xpairs) >= 2:
        px = np.array([p[0] for p in xpairs], dtype=float)
        vv = np.array([p[1] for p in xpairs], dtype=float)
        if np.ptp(px) > 1:
            A = np.polyfit(px, vv, 1)
            if np.max(np.abs(np.polyval(A, px) - vv)) <= max(0.6, 0.05 * max(1.0, np.ptp(vv))):
                x_a, x_b = float(A[0]), float(A[1])
    y_a = y_b = None
    if len(ypairs) >= 2:
        py = np.array([p[0] for p in ypairs], dtype=float)
        vv = np.array([p[1] for p in ypairs], dtype=float)
        if np.ptp(py) > 1:
            A2 = np.polyfit(py, vv, 1)
            if np.max(np.abs(np.polyval(A2, py) - vv)) <= max(0.05, 0.08 * max(1e-9, np.ptp(vv))):
                y_a, y_b = float(A2[0]), float(A2[1])

    # 每条颜色的曲线掩膜（去掉图例色块等小水平短条，识别图例标签）
    curves = []
    for mask, grp in color_groups:
        comps = components(mask)
        swatches = []
        curve_mask = np.zeros_like(mask)
        for size, bbox, pix in comps:
            bx0, by0, bx1, by1 = bbox
            w = bx1 - bx0 + 1
            hh = by1 - by0 + 1
            if size >= 20 and hh <= 6 and 8 <= w <= 42:
                swatches.append(bbox)
                continue
            if size >= 12:
                for (x, y) in pix:
                    curve_mask[y, x] = True
        if curve_mask.sum() < 30:
            continue
        ys, xs = np.nonzero(curve_mask)
        rgb = arr[ys, xs].mean(axis=0)
        name = color_name(*rgb)
        label = ''
        for (bx0, by0, bx1, by1) in swatches:
            cy = (by0 + by1) / 2.0
            for it in ocr_items:
                if abs(it['cy'] - cy) <= max(10, (by1 - by0 + 1) * 2.0) and -2 <= (it['x0'] - bx1) <= 90:
                    if len(it['text']) <= 20:
                        label = it['text']
                        break
            if label:
                break
        curves.append({'mask': curve_mask, 'name': name, 'label': label, 'rgb': tuple(int(c) for c in rgb)})

    if len(curves) < 2:
        print('未检测到两条以上曲线' + ('（仅识别到 OCR 文本）' if ocr_items else ''))
        return

    out = []
    out.append(f'【折线图解析】图像 {W}x{H}，检测到 {len(curves)} 条曲线：')
    desc = []
    for c in curves:
        desc.append(f"{c['label'] or '未标注'}={c['name']}(RGB{c['rgb']})")
    out.append('曲线/图例: ' + '；'.join(desc))
    if xtick_px:
        tick_vals = []
        for tx in xtick_px:
            if x_a is not None:
                tick_vals.append(f'{x_a * tx + x_b:.2f}'.rstrip('0').rstrip('.'))
        if tick_vals:
            out.append('x轴刻度: ' + ', '.join(tick_vals))
    if y_a is not None and ypairs:
        out.append('y轴刻度: ' + ', '.join(f'{v:g}' for _, v in ypairs))

    # 采样每个整数 x
    if x_a is not None and abs(x_a) > 1e-9:
        lo_px, hi_px = (x0, x1) if x_a > 0 else (x1, x0)
        v1 = x_a * x0 + x_b
        v2 = x_a * x1 + x_b
        lo = min(v1, v2)
        hi = max(v1, v2)
        xs_vals = list(range(int(np.ceil(lo - 1e-6)), int(np.floor(hi + 1e-6)) + 1))
        if len(xs_vals) > 60:
            xs_vals = xs_vals[:60]
    else:
        xs_vals = []

    def sample(mask, px):
        px = int(round(px))
        for wdt in (0, 1, 2, 3):
            ys_all = []
            for xx in range(max(x0 + 1, px - wdt), min(x1, px + wdt) + 1):
                ys_col = np.nonzero(mask[max(y0 + 1, 0): y1, xx])[0]
                if len(ys_col):
                    ys_all.extend((ys_col + max(y0 + 1, 0)).tolist())
            if ys_all:
                return float(np.median(ys_all))
        return None

    if xs_vals:
        out.append('\n逐点读数（x → 各曲线数值，小字/高者为上；按像素 y 判定：y 越小越高）：')
        higher_map = []
        rows = []
        for xv in xs_vals:
            px = (xv - x_b) / x_a
            vals = []
            for c in curves:
                py = sample(c['mask'], px)
                if py is None:
                    vals.append(None)
                else:
                    if y_a is not None:
                        vals.append(y_a * py + y_b)
                    else:
                        vals.append(py)
            avail = [(i, v) for i, v in enumerate(vals) if v is not None]
            if len(avail) < len(curves):
                continue
            # 判断高低：有 y 轴映射时数值越大越高，否则像素 y 越小越高
            if y_a is not None:
                top = max(avail, key=lambda t: t[1])
            else:
                top = min(avail, key=lambda t: t[1])
            # 差距过小视为持平
            sorted_vals = sorted([v for _, v in avail])
            if y_a is not None:
                tie = abs(sorted_vals[-1] - sorted_vals[0]) < max(1e-9, 0.002 * max(abs(sorted_vals[-1]), 1e-9))
            else:
                tie = abs(sorted_vals[-1] - sorted_vals[0]) < 1.5
            nm = '持平' if tie else f"{curves[top[0]]['label'] or curves[top[0]]['name']}更高"
            def fmt(v):
                if v is None:
                    return 'NA'
                if y_a is not None:
                    return f'{v:.3f}'.rstrip('0').rstrip('.')
                return f'y={v:.0f}'
            row = f'x={xv}: ' + ', '.join(f"{curves[i]['label'] or curves[i]['name']}={fmt(v)}" for i, v in enumerate(vals)) + f' → {nm}'
            rows.append(row)
            if not tie:
                higher_map.append((xv, top[0]))
        out.append('\n'.join(rows[:45]))
        # 汇总每种颜色更高的 x
        for ci, c in enumerate(curves):
            hit = [str(xv) for xv, ti in higher_map if ti == ci]
            if hit:
                out.append(f"{c['label'] or c['name']}（{c['name']}）数值更高的 x：{', '.join(hit)}")
    else:
        out.append('未识别到 x 轴刻度数值，无法换算整数坐标；可改用 OCR 文本判断。')

    txt = '\n'.join(out)
    print(txt[:3500])


if __name__ == '__main__':
    try:
        main()
    except Exception as e:
        print(f'图表解析失败: {e}')
