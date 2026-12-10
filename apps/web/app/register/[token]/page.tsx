"use client";

import { useQueryClient } from "@tanstack/react-query";
import { useParams, useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { api } from "@/lib/api";
import { vendorErrorMessage } from "@/lib/errors";
import { AuthFrame, FloatingInput } from "@/components/auth-frame";
import { Button, ErrorNote, LoadingState } from "@/components/ui";
import { useSession } from "@/components/providers";

type Preview = {
  exhibitionName: string;
  formName: string;
  formVersion: number;
  organizationName: string;
};

export default function RegisterPage() {
  const params = useParams<{ token: string }>();
  const router = useRouter();
  const client = useQueryClient();
  const { refresh } = useSession();
  const [preview, setPreview] = useState<Preview | null>(null);
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [companyName, setCompanyName] = useState("");
  const [phone, setPhone] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const [loadingPreview, setLoadingPreview] = useState(true);

  useEffect(() => {
    setLoadingPreview(true);
    void api<{ data: Preview }>("/auth/register/preview", {
      method: "POST",
      body: JSON.stringify({ token: params.token }),
    })
      .then((result) => setPreview(result.data))
      .catch((caught) => setError(vendorErrorMessage(caught, "This registration link is not valid.")))
      .finally(() => setLoadingPreview(false));
  }, [params.token]);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setError("");
    setPending(true);
    try {
      const result = await api<{ data: { assignmentId: string | null } }>("/auth/register", {
        method: "POST",
        body: JSON.stringify({
          token: params.token,
          email,
          name,
          companyName: companyName.trim() || undefined,
          phone,
          password,
        }),
      });
      await refresh();
      await client.invalidateQueries();
      router.push(result.data.assignmentId ? `/vendor/assignments/${result.data.assignmentId}` : "/vendor");
    } catch (caught) {
      setError(vendorErrorMessage(caught, "Registration failed. Please try again."));
    } finally {
      setPending(false);
    }
  }

  const description = preview
    ? `${preview.organizationName} · ${preview.exhibitionName} · ${preview.formName} v${preview.formVersion}`
    : "Checking the registration link…";

  return (
    <AuthFrame
      title="Vendor registration"
      description={description}
      onSubmit={(event) => void submit(event)}
      overlay={
        loadingPreview || pending ? (
          <LoadingState
            label={loadingPreview ? "Checking registration link…" : "Creating your account…"}
            description="Please wait a moment."
          />
        ) : null
      }
    >
      <ErrorNote message={error} />
      {preview ? (
        <>
          <FloatingInput label="Email" type="email" required value={email} onChange={(event) => setEmail(event.target.value)} disabled={pending} autoComplete="email" />
          <FloatingInput label="Your name" required value={name} onChange={(event) => setName(event.target.value)} disabled={pending} autoComplete="name" />
          <FloatingInput label="Company name (optional)" value={companyName} onChange={(event) => setCompanyName(event.target.value)} disabled={pending} autoComplete="organization" />
          <FloatingInput label="Mobile number" type="tel" required value={phone} onChange={(event) => setPhone(event.target.value)} disabled={pending} autoComplete="tel" />
          <FloatingInput label="Password" type="password" required value={password} onChange={(event) => setPassword(event.target.value)} disabled={pending} autoComplete="new-password" />
          <Button type="submit" variant="primary" size="xl" className="max-sm:px-4" disabled={pending}>
            Create account
          </Button>
        </>
      ) : null}
    </AuthFrame>
  );
}
