"""Check where a saved drawing appears in a rendered packet. Requires PyMuPDF, NumPy and OpenCV."""
import argparse
from pathlib import Path

import cv2
import numpy as np
import pymupdf


def source_image(path):
    if path.suffix.lower() == ".pdf":
        with pymupdf.open(path) as doc:
            images = doc[0].get_images()
            if not images:
                raise ValueError("No embedded drawing found on the first sheet")
            xref = max(images, key=lambda image: image[2] * image[3])[0]
            data = doc.extract_image(xref)["image"]
    else:
        data = path.read_bytes()
    return cv2.imdecode(np.frombuffer(data, np.uint8), cv2.IMREAD_GRAYSCALE)


def artwork_match(original, page):
    # Estimate placement from corresponding visual features, then compare the
    # full restored drawing. Features alone would also match partial crops.
    sift = cv2.SIFT_create()
    points, features = sift.detectAndCompute(original, None)
    targets, candidates = sift.detectAndCompute(page, None)
    if features is None or candidates is None or len(candidates) < 2:
        return 0
    pairs = cv2.BFMatcher().knnMatch(features, candidates, k=2)
    good = [a for a, b in pairs if a.distance < 0.72 * b.distance]
    if len(good) < 12:
        return 0
    src = np.float32([points[m.queryIdx].pt for m in good])
    dst = np.float32([targets[m.trainIdx].pt for m in good])
    transform, inliers = cv2.estimateAffinePartial2D(src, dst, method=cv2.RANSAC)
    if transform is None or inliers.sum() < 12:
        return 0
    height, width = original.shape
    corners = np.float32([[[0, 0], [width-1, 0], [0, height-1], [width-1, height-1]]])
    bounds = cv2.transform(corners, transform)[0]
    if np.any(bounds < -1) or np.any(bounds > [page.shape[1], page.shape[0]]):
        return 0
    restored = cv2.warpAffine(page, transform, (width, height), flags=cv2.INTER_LINEAR | cv2.WARP_INVERSE_MAP)
    return cv2.matchTemplate(restored, original, cv2.TM_CCOEFF_NORMED).item()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("sheet", type=Path)
    parser.add_argument("packet", type=Path)
    parser.add_argument("--pages", type=int, default=3)
    args = parser.parse_args()
    image = source_image(args.sheet)
    with pymupdf.open(args.packet) as doc:
        if len(doc) != args.pages:
            raise SystemExit(f"Expected {args.pages} pages, got {len(doc)}")
        scores = []
        for page in doc:
            pix = page.get_pixmap(matrix=pymupdf.Matrix(2, 2), colorspace=pymupdf.csGRAY)
            gray = np.frombuffer(pix.samples, np.uint8).reshape(pix.height, pix.width)
            if gray.std() < 3:
                raise SystemExit(f"Page {page.number + 1} looks blank")
            scores.append(artwork_match(image, gray))
    print("Full-drawing correlation by page:", [round(s, 3) for s in scores])
    if max(scores) < 0.90:
        raise SystemExit("Could not verify the full original drawing in this packet")
