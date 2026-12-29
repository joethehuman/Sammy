import type { Metadata } from "next";
import "./style.css";
import "./game-reader.css";
import "./demo.css";

export const metadata: Metadata = {
  icons: { icon: "/icon.png", apple: "/apple-icon.png" },
  title: "Sammy",
  description: "Talk with Sammy, pick up a project and find your saved work.",
};

export default function Layout({ children }: Readonly<{ children: React.ReactNode }>) {
  const demo =
    process.env.SAMMY_LOCAL_DEMO === "1" && Reflect.get(globalThis, Symbol.for("sammy.localDemo")) === true;
  return (
    <html lang="en">
      <body data-demo={demo || undefined}>
        {demo && (
          <aside className="demo-banner" aria-label="Local demo">
            <strong>Local demo</strong> · Simulated replies and reviews
            <span> · Use fictional details only</span>
          </aside>
        )}
        {children}
      </body>
    </html>
  );
}
