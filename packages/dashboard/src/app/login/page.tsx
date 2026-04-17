import { Suspense } from "react";
import { LoginForm } from "@/components/login-form";

export const metadata = {
  title: "Sign in — Polymarket LP",
};

export default function LoginPage(): React.JSX.Element {
  return (
    // Full-height wrapper with subtle gradient background
    <div className="flex h-full flex-col bg-gradient-to-br from-background via-background to-secondary/30">
      <Suspense>
        <LoginForm />
      </Suspense>
    </div>
  );
}
