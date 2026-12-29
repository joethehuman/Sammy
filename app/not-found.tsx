import Link from "next/link";
import { ArrowLeft } from "lucide-react";
import { Button } from "../components/ui/button";
import { Card } from "../components/ui/card";
import { SammyOrbit } from "./sammy";

export default function NotFound() {
  return (
    <main className="unavailable">
      <Card className="empty-household">
        <SammyOrbit />
        <h1>Profile unavailable</h1>
        <p>This link may have expired or belongs to a different account.</p>
        <Button asChild variant="secondary">
          <Link href="/">
            <ArrowLeft /> Back to Sammy
          </Link>
        </Button>
      </Card>
    </main>
  );
}
