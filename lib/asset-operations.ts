import { familySafeText } from "./family-policy";

export type PhotoOperation =
  | { type: "generate"; prompt: string }
  | { type: "crop"; left: number; top: number; width: number; height: number }
  | { type: "rotate"; degrees: number }
  | { type: "resize"; width: number; height: number }
  | { type: "label"; text: string; left: number; top: number; size: number; color: "white" | "black" };

export type PdfOperation =
  | { type: "replace"; find: string; replacement: string }
  | { type: "pages"; pages: number[] }
  | { type: "rotate"; degrees: number; pages?: number[] }
  | { type: "fill"; fields: Record<string, string | boolean | string[]> }
  | { type: "ocr" };

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function between(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
}

function pageList(value: unknown): value is number[] {
  return Array.isArray(value) && value.length > 0 && value.length <= 8 && value.every((n) => between(n, 1, 8));
}

function only(value: Record<string, unknown>, keys: string[]) {
  return Object.keys(value).every((key) => key === "type" || keys.includes(key));
}

export function isPhotoOperation(value: unknown): value is PhotoOperation {
  if (!object(value)) return false;
  const { type, prompt, left, top, width, height, degrees, text, size, color } = value;
  switch (type) {
    case "generate":
      return only(value, ["prompt"]) && familySafeText(prompt, 1200);
    case "crop":
      return (
        only(value, ["left", "top", "width", "height"]) &&
        between(left, 0, 8191) &&
        between(top, 0, 8191) &&
        between(width, 1, 8192) &&
        between(height, 1, 8192)
      );
    case "rotate":
      return only(value, ["degrees"]) && between(degrees, -359, 359) && degrees !== 0;
    case "resize":
      return (
        only(value, ["width", "height"]) &&
        between(width, 1, 8192) &&
        between(height, 1, 8192) &&
        width * height <= 32_000_000
      );
    case "label":
      return (
        only(value, ["text", "left", "top", "size", "color"]) &&
        familySafeText(text, 160) &&
        !/[\r\n]/u.test(text) &&
        between(left, 0, 8191) &&
        between(top, 0, 8191) &&
        between(size, 8, 300) &&
        (color === "white" || color === "black")
      );
    default:
      return false;
  }
}

export function isPdfOperation(value: unknown): value is PdfOperation {
  if (!object(value)) return false;
  const { type, find, replacement, pages, degrees, fields } = value;
  switch (type) {
    case "replace":
      return (
        only(value, ["find", "replacement"]) &&
        familySafeText(find, 800) &&
        (replacement === "" || familySafeText(replacement, 800))
      );
    case "pages":
      return only(value, ["pages"]) && pageList(pages);
    case "rotate":
      return (
        only(value, ["degrees", "pages"]) &&
        (degrees === 90 || degrees === 180 || degrees === 270 || degrees === -90) &&
        (pages === undefined || (pageList(pages) && new Set(pages).size === pages.length))
      );
    case "fill":
      return (
        only(value, ["fields"]) &&
        object(fields) &&
        Object.keys(fields).length > 0 &&
        Object.keys(fields).length <= 20 &&
        Object.entries(fields).every(
          ([name, content]) =>
            familySafeText(name, 160) &&
            (typeof content === "boolean" ||
              content === "" ||
              familySafeText(content, 500) ||
              (Array.isArray(content) &&
                content.length <= 12 &&
                content.every((option) => familySafeText(option, 160)))),
        )
      );
    case "ocr":
      return only(value, []);
    default:
      return false;
  }
}

export class AssetEditError extends Error {}
