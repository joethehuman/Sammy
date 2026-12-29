"use client";

import { Button } from "../components/ui/button";
import { Card } from "../components/ui/card";
import { Brand } from "./sammy";

export default function AppError({ retry }: { error: Error & { digest?: string }; retry: () => void }) {
  return (
    <main id="workspace" className="unavailable">
      <Card className="empty-household">
        <Brand />
        <h1>Sammy couldn’t load this page</h1>
        <Button type="button" onClick={retry}>
          Try again
        </Button>
      </Card>
    </main>
  );
}
