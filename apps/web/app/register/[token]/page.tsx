"use client";

import { useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { ApiError, api } from "@/lib/api";
import { vendorErrorMessage } from "@/lib/errors";
import { AuthFrame, FloatingInput } from "@/components/auth-frame";
import { Button, ErrorNote, LoadingState } from "@/components/ui";
import { useSession } from "@/components/providers";
import { ContractorDetailsFields, type StandSponsor } from "@/components/contractor-details-fields";

type Preview = {
  exhibitionName: string;
  formName: string;
  formVersion: number;
  organizationName: string;
  standOptions: string[];
};

const MIN_PASSWORD_LENGTH = 7;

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
  const [stands, setStands] = useState<StandSponsor[]>([{ standNumber: "", sponsorCompanyName: "" }]);
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [error, setError] = useState("");
  const [accountExists, setAccountExists] = useState(false);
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
    setAccountExists(false);

    if (!companyName.trim()) {
      setError("Enter your contractor company name.");
      return;
    }
    for (const [index, row] of stands.entries()) {
      if (!row.standNumber.trim()) {
        setError(`Choose stand number${stands.length > 1 ? ` for stand ${index + 1}` : ""}.`);
        return;
      }
      if (row.sponsorCompanyName.trim().length < 2) {
        setError(`Enter the sponsor / exhibitor company name${stands.length > 1 ? ` for stand ${index + 1}` : ""}.`);
        return;
      }
    }
    if (password.length <= 6) {
      setError("Password must be more than 6 characters.");
      return;
    }
    if (password !== confirmPassword) {
      setError("Password and confirm password must be the same.");
      return;
    }

    setPending(true);
    try {
      const result = await api<{ data: { assignmentId: string | null } }>("/auth/register", {
        method: "POST",
        body: JSON.stringify({
          token: params.token,
          email,
          name,
          companyName: companyName.trim(),
          phone,
          stands: stands.map((row) => ({
            standNumber: row.standNumber.trim(),
            sponsorCompanyName: row.sponsorCompanyName.trim(),
          })),
          password,
          confirmPassword,
        }),
      });
      await client.invalidateQueries();
      await refresh();
      const next = result.data.assignmentId ? `/vendor/assignments/${result.data.assignmentId}` : "/vendor";
      router.replace(next);
    } catch (caught) {
      if (caught instanceof ApiError && (caught.code === "ACCOUNT_EXISTS" || /already exists/i.test(caught.message))) {
        setAccountExists(true);
        setError("Your account already exists. Please login.");
      } else if (caught instanceof ApiError && (caught.code === "STAND_TAKEN" || /already registered with stand/i.test(caught.message))) {
        setError(
          caught.message && !/something went wrong/i.test(caught.message)
            ? caught.message
            : "A contractor is already registered with this stand number. Please choose a different stand.",
        );
      } else {
        setError(vendorErrorMessage(caught, "Registration failed. Please try again."));
      }
      setPending(false);
    }
  }

  const description = preview
    ? `${preview.organizationName} · ${preview.exhibitionName} · ${preview.formName} v${preview.formVersion}`
    : "Checking the registration link…";

  return (
    <AuthFrame
      title="Contractor Registration"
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
      {accountExists ? (
        <Button asChild variant="primary" size="xl" className="max-sm:px-4">
          <Link href="/login">Go to login</Link>
        </Button>
      ) : null}
      {preview && !accountExists ? (
        <>
          <FloatingInput label="Email" type="email" required value={email} onChange={(event) => setEmail(event.target.value)} disabled={pending} autoComplete="email" />
          <FloatingInput label="Your name" required value={name} onChange={(event) => setName(event.target.value)} disabled={pending} autoComplete="name" />
          <FloatingInput label="Contractor Company name" required value={companyName} onChange={(event) => setCompanyName(event.target.value)} disabled={pending} autoComplete="organization" />
          <FloatingInput label="Mobile number" type="tel" required value={phone} onChange={(event) => setPhone(event.target.value)} disabled={pending} autoComplete="tel" />
          <ContractorDetailsFields
            stands={stands}
            standOptions={preview.standOptions ?? []}
            disabled={pending}
            onChange={setStands}
          />
          <FloatingInput
            label="Password"
            type="password"
            required
            minLength={MIN_PASSWORD_LENGTH}
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            disabled={pending}
            autoComplete="new-password"
          />
          <FloatingInput
            label="Confirm password"
            type="password"
            required
            minLength={MIN_PASSWORD_LENGTH}
            value={confirmPassword}
            onChange={(event) => setConfirmPassword(event.target.value)}
            disabled={pending}
            autoComplete="new-password"
          />
          <p className="text-center text-xs text-muted">Password must be more than 6 characters and match confirm password.</p>
          <Button type="submit" variant="primary" size="xl" className="max-sm:px-4" disabled={pending}>
            Create account
          </Button>
          <p className="text-center text-sm text-muted">
            Already registered?{" "}
            <Link className="font-medium underline" href="/login">Login</Link>
          </p>
        </>
      ) : null}
      {preview && accountExists ? (
        <p className="text-center text-sm text-muted">
          Use the same email you registered with.
        </p>
      ) : null}
    </AuthFrame>
  );
}
