"use client";

import { Eye, EyeOff } from "lucide-react";
import { useId, useState } from "react";
import { BRAND_LOGO } from "./brand-mark";

/**
 * Sign-in, invitation, and password screens. They copy the parent site's login page: the logo bar,
 * then one narrow card with corner brackets and a centered title. Always dark, like the form page.
 */
export function AuthFrame({
  title,
  description,
  onSubmit,
  overlay,
  children,
}: {
  title: string;
  description?: React.ReactNode;
  onSubmit: (event: React.FormEvent) => void;
  overlay?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <div className="dark brand-page brand-page--auth font-form">
      {/* Hero still from forum.iktva.sa — the same poster the homepage video uses. */}
      <div className="auth-hero" aria-hidden="true" />
      {overlay}
      <nav className="brand-nav brand-nav--auth" aria-label="iktva 2027">
        <img src={BRAND_LOGO} alt="iktva 2027" className="brand-nav-logo" />
      </nav>
      <main className="auth-screen">
        <div className="brand-shell brand-shell--narrow">
          <form onSubmit={onSubmit} className="brand-card brand-card--login auth-card">
            <div className="grid gap-4">
              <h1 className="auth-title">{title}</h1>
              {description ? <p className="break-words text-center text-sm leading-6 text-muted">{description}</p> : null}
            </div>
            {children}
          </form>
        </div>
      </main>
    </div>
  );
}

/** Text input with the label inside the box. The label shrinks once the field has focus or a value. */
export function FloatingInput({
  label,
  value,
  type,
  ...props
}: Omit<React.ComponentProps<"input">, "value" | "className" | "placeholder"> & { label: string; value: string }) {
  const id = useId();
  const [visible, setVisible] = useState(false);
  const isPassword = type === "password";
  const inputType = isPassword ? (visible ? "text" : "password") : type;

  return (
    <div className={isPassword ? "ff ff--password" : "ff"} data-filled={value ? "true" : undefined}>
      <input id={id} className="ff-control" placeholder=" " type={inputType} value={value} {...props} />
      <label htmlFor={id}>{label}</label>
      {isPassword ? (
        <button
          type="button"
          className="ff-reveal"
          aria-label={visible ? "Hide password" : "Show password"}
          aria-pressed={visible}
          disabled={props.disabled}
          onClick={() => setVisible((current) => !current)}
        >
          {visible ? <EyeOff size={18} aria-hidden /> : <Eye size={18} aria-hidden />}
        </button>
      ) : null}
    </div>
  );
}
