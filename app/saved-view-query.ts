"use client";

import { createContext } from "react";

// A hidden Saved slot keeps its own filter and layout as other tabs change URL.
export const SavedViewQuery = createContext<string | null>(null);
