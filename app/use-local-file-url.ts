"use client";

import { useEffect, useState } from "react";

export function useLocalFileUrl(file?: File) {
  const [local, setLocal] = useState<{ file: File; url: string }>();
  useEffect(() => {
    if (!file) return;
    const url = URL.createObjectURL(file);
    setLocal({ file, url });
    return () => URL.revokeObjectURL(url);
  }, [file]);
  return file && local?.file === file ? local.url : undefined;
}
