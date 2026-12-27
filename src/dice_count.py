#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
无文字图片的视觉兜底：统计图中类似骰子的彩色物体数量。

用法: python3 dice_count.py <image_path>
输出: 识别不到时输出空；识别到时输出两行中文说明（含“骰子总数 = N”）。

思路:
  1. PIL 读图，透明底(PNG alpha)合成到白底（骰子的点数通常是透明孔）；
  2. 转 HSV，取彩色像素(s>45, v>35)按色相分 5 桶（红/黄橙/绿/青蓝/紫）；
  3. 每个色桶做连通域，面积 >= 图面积 0.6% 的块视为一颗骰子；
     同一色内中心距离过近的碎块合并，不同色的块分别计数。
局限: 同色多颗且互相分离时会按连通域数量计数；重叠的不同色骰子分别计入。
"""
import sys


def main():
    if len(sys.argv) < 2:
        return
    try:
        import numpy as np
        import cv2
        from PIL import Image
    except Exception:
        return

    try:
        im = Image.open(sys.argv[1])
        if im.mode in ("RGBA", "LA", "P"):
            im = im.convert("RGBA")
            bg = Image.new("RGBA", im.size, (255, 255, 255, 255))
            im = Image.alpha_composite(bg, im).convert("RGB")
        else:
            im = im.convert("RGB")
        rgb = np.array(im)
    except Exception:
        return

    H, W = rgb.shape[:2]
    if H < 8 or W < 8:
        return
    hsv = cv2.cvtColor(rgb, cv2.COLOR_RGB2HSV)
    h, s, v = [hsv[..., i].astype(int) for i in range(3)]
    mask = ((s > 45) & (v > 35)).astype(np.uint8)
    if float(mask.mean()) < 0.02:
        return  # 几乎没有彩色区域，不适合用颜色法

    bins = [
        ("红", ((h < 8) | (h >= 170))),
        ("黄/橙", (h >= 8) & (h < 35)),
        ("绿", (h >= 35) & (h < 85)),
        ("青/蓝", (h >= 85) & (h < 135)),
        ("紫", (h >= 135) & (h < 170)),
    ]
    min_area = max(400, int(H * W * 0.006))
    total = 0
    details = []
    for name, b in bins:
        m = (mask.astype(bool) & b).astype(np.uint8)
        n, _lab, st, ce = cv2.connectedComponentsWithStats(m, 8)
        comps = []
        for i in range(1, n):
            area = int(st[i, cv2.CC_STAT_AREA])
            if area < min_area:
                continue
            w = int(st[i, cv2.CC_STAT_WIDTH])
            h = int(st[i, cv2.CC_STAT_HEIGHT])
            if w <= 0 or h <= 0:
                continue
            ar = w / float(h)
            # 骰子近似正方形/圆角方块：过滤细长人物、不规则地图色块等噪声
            if ar < 0.55 or ar > 1.8:
                continue
            extent = area / float(w * h)
            if extent < 0.45:
                continue
            comps.append((area, (float(ce[i][0]), float(ce[i][1]))))
        comps.sort(reverse=True)
        kept = []
        for area, c in comps:
            if all(
                abs(c[0] - k[1][0]) > W * 0.08 or abs(c[1] - k[1][1]) > H * 0.08
                for k in kept
            ):
                kept.append((area, c))
        if kept:
            total += len(kept)
            details.append("%s×%d" % (name, len(kept)))

    if total == 0 or total > 15:
        return
    print("【图片视觉分析】未识别到文字；按颜色/轮廓检测到 %d 颗类似骰子的彩色物体（%s）。" % (total, "、".join(details)))
    print("骰子总数 = %d" % total)


if __name__ == "__main__":
    main()
