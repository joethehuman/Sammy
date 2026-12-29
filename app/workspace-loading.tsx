import { LoaderCircle } from "lucide-react";

export function LoadingStatus({ children }: { children: string }) {
  return (
    <p className="page-pending" role="status">
      <LoaderCircle size={17} className="motion-safe:animate-spin" aria-hidden />
      {children}
    </p>
  );
}
