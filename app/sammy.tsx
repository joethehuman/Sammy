import Image from "next/image";
import Link from "next/link";
import { Card } from "../components/ui/card";
import type { AvatarPreset } from "../lib/voice-presets";

export function Brand() {
  return <span className="brand">Sammy</span>;
}

export function Sammy({
  avatar = "reef-blue",
  size = 96,
  inlineSrc,
}: {
  avatar?: AvatarPreset;
  size?: number;
  inlineSrc?: string;
}) {
  return (
    <Image
      className="shark"
      alt=""
      src={inlineSrc ?? `/avatars/${avatar}.png`}
      width={size}
      height={size}
      unoptimized
      decoding={inlineSrc ? "sync" : undefined}
      style={{ width: size, height: size }}
    />
  );
}

export function SammyOrbit({ avatar, children }: { avatar?: AvatarPreset; children?: React.ReactNode }) {
  return (
    <span className="sammy-orbit" aria-hidden>
      <span className="orbit-water">
        {children}
        <Sammy avatar={avatar} size={120} />
      </span>
      <i />
      <i />
      <i />
    </span>
  );
}

export function SignInView({ children }: { children: React.ReactNode }) {
  return (
    <main className="login-shell">
      <div className="login-brand">
        <Link href="/" className="brand-link">
          <Brand />
        </Link>
      </div>
      <Card className="login-card">
        <div className="login-art">
          <SammyOrbit />
        </div>
        <div className="login-fields">
          <h1>Welcome back</h1>
          <p className="muted">Sign in to chat with Sammy.</p>
          {children}
          <nav aria-label="About Sammy" className="about-links">
            <Link className="text-link" href="/account/about">
              About
            </Link>
            <Link className="text-link" href="/account/about/privacy">
              Privacy
            </Link>
          </nav>
        </div>
      </Card>
    </main>
  );
}
