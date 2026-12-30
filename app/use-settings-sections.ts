"use client";

import { useLayoutEffect, useRef, useState, type MouseEvent } from "react";

// Settings scroll with the document. Chat and the thread list have their own scroll containers.
export function useSettingsSections(ids: string[]) {
  const navigation = useRef<HTMLElement>(null);
  const [current, setCurrent] = useState(ids[0]);
  const [available, setAvailable] = useState(ids);
  const jump = useRef<(id: string) => void>(null);
  const sectionKey = ids.join(" ");

  useLayoutEffect(() => {
    if (!sectionKey) return;
    const nav = navigation.current!;
    const layout = nav.closest<HTMLElement>(".settings-layout")!;
    const content = layout.querySelector<HTMLElement>(".settings-content")!;
    const workspace = layout.closest(".profile-workspace");
    const banner = workspace?.querySelector(".admin-profile-banner");
    const sections = sectionKey.split(" ");
    const here = location.pathname + location.search;
    let targets: HTMLElement[] = [];
    let destination = "";
    let keepAligned = false;
    let alignment = 0;
    let behavior: ScrollBehavior = "instant";
    let frame = 0;
    // Returning to a cached route can append the new anchor to the fragment
    // from its first load (e.g. #memory#threads). Keep the requested section.
    const fragments = location.hash.slice(1).split("#");
    if (fragments.length > 1 && fragments.every((id) => sections.includes(id))) {
      history.replaceState(null, "", "#" + fragments.at(-1));
    }
    const initialHash = location.hash;
    let readingPosition: number | undefined;
    let loadFrame = 0;

    function measure() {
      const offset = banner?.getBoundingClientRect().height ?? 0;
      layout.style.setProperty("--banner-offset", offset + "px");
      layout.style.setProperty("--selector-offset", nav.offsetHeight + "px");
    }

    function position(section: HTMLElement) {
      return section.getBoundingClientRect().top - parseFloat(getComputedStyle(section).scrollMarginTop);
    }

    function scrollTarget(section: HTMLElement) {
      return Math.min(scrollY + position(section), document.documentElement.scrollHeight - innerHeight);
    }

    function highlight() {
      frame = 0;
      // A smooth jump may travel through several other headings. Keep the chosen
      // link selected until the reader takes over scrolling.
      if (!targets.length || keepAligned) return;
      // Several short sections can be visible at the end. Honor an explicit jump
      // there until the reader scrolls away.
      const atEnd = document.documentElement.scrollHeight - innerHeight - scrollY <= 2;
      const selected = targets.find((target) => target.id === destination);
      if (selected) {
        const distance = position(selected);
        const editing =
          selected.contains(document.activeElement) && selected.getBoundingClientRect().top < innerHeight;
        if (Math.abs(distance) < 2 || (distance >= -2 && (atEnd || editing))) {
          setCurrent(selected.id);
          return;
        }
      }
      const active =
        atEnd && scrollY > 0 ? targets.at(-1) : targets.filter((section) => position(section) <= 48).at(-1);
      setCurrent((active ?? targets[0]).id);
    }

    function onScroll() {
      if (!keepAligned && initialHash && document.readyState !== "complete") readingPosition = scrollY;
      if (!frame) frame = requestAnimationFrame(highlight);
    }

    function move(id: string, animate = false) {
      destination = id;
      keepAligned = !!id;
      const section = targets.find((target) => target.id === id);
      if (!section) return;
      // A bookmark can lead to a folded panel or a model group inside one.
      const disclosure = section.closest("details");
      if (disclosure) disclosure.open = true;
      section.querySelector<HTMLElement>("summary, h2, h3")?.focus({ preventScroll: true });
      setCurrent(id);
      behavior = animate && !matchMedia("(prefers-reduced-motion: reduce)").matches ? "smooth" : "instant";
      alignment = scrollTarget(section);
      section.scrollIntoView({ block: "start", behavior });
    }

    function restore() {
      if (location.pathname + location.search !== here) return;
      const id = location.hash.slice(1);
      move(sections.includes(id) ? id : "");
      onScroll();
    }

    function finishLoad() {
      // Browsers can replay the original fragment between DOMContentLoaded and
      // load, after a streamed section resolves. Respect any intervening scroll.
      loadFrame = requestAnimationFrame(() => {
        if (location.pathname + location.search !== here || location.hash !== initialHash) return;
        if (keepAligned) restore();
        else if (readingPosition !== undefined) window.scrollTo({ top: readingPosition, behavior: "instant" });
      });
    }

    function release(event: Event) {
      // Stop following streamed layout changes on interaction. A reader may still
      // be editing a short section near the end when a save message adds height.
      keepAligned = false;
      if (initialHash && document.readyState !== "complete") readingPosition = scrollY;
      if (
        event.type === "wheel" ||
        event.type === "touchmove" ||
        event.target === document.documentElement ||
        (event instanceof KeyboardEvent &&
          ["ArrowDown", "ArrowUp", "Home", "End", "PageUp", "PageDown", " "].includes(event.key))
      ) {
        destination = "";
      }
    }

    function focus(event: FocusEvent) {
      const target = targets.find((section) => section.contains(event.target as Node));
      if (!target) return;
      destination = target.id;
      setCurrent(target.id);
    }

    const resize = new ResizeObserver(() => {
      measure();
      // Keep a deep link below streamed content in place until the user interacts.
      const target = keepAligned && targets.find((section) => section.id === destination);
      if (target) {
        // ResizeObserver also fires when a menu closes. Only redirect the scroll
        // if the destination itself moved, including a shift in the sticky header.
        const next = scrollTarget(target);
        if (Math.abs(next - alignment) > 1) {
          alignment = next;
          target.scrollIntoView({ block: "start", behavior });
        }
      }
      onScroll();
    });
    resize.observe(nav);
    // The shell applies the new view's safe-area padding after a route change.
    if (workspace) resize.observe(workspace);
    if (banner) resize.observe(banner);
    function collect() {
      const previous = targets;
      targets = sections.flatMap((id) => content.querySelector<HTMLElement>("#" + id) ?? []);
      if (previous.length !== targets.length || previous.some((target, i) => target !== targets[i])) {
        setAvailable(targets.map((target) => target.id));
        for (const target of targets) resize.observe(target);
      }
      if (destination && !previous.some((target) => target.id === destination)) move(destination);
      if (targets.length === sections.length) stream.disconnect();
    }
    const stream = new MutationObserver(collect);
    stream.observe(content, { childList: true, subtree: true });
    measure();
    collect();
    restore();
    jump.current = (id) => move(id, true);
    if (initialHash) window.addEventListener("load", finishLoad, { once: true });
    window.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("popstate", restore);
    window.addEventListener("hashchange", restore);
    content.addEventListener("focusin", focus);
    const inputEvents = ["wheel", "touchstart", "touchmove", "pointerdown", "keydown"];
    for (const event of inputEvents) window.addEventListener(event, release, { passive: true, capture: true });

    return () => {
      cancelAnimationFrame(frame);
      cancelAnimationFrame(loadFrame);
      content.removeEventListener("focusin", focus);
      resize.disconnect();
      stream.disconnect();
      window.removeEventListener("load", finishLoad);
      window.removeEventListener("scroll", onScroll);
      window.removeEventListener("popstate", restore);
      window.removeEventListener("hashchange", restore);
      for (const event of inputEvents) window.removeEventListener(event, release, true);
    };
  }, [sectionKey]);

  function follow(event: MouseEvent<HTMLAnchorElement>, id: string) {
    if (event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    if (location.hash !== "#" + id) history.pushState(null, "", "#" + id);
    jump.current?.(id);
  }

  return { navigation, current, follow, available };
}
