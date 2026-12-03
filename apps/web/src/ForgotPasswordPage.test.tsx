import { render, screen } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { ClientError, type Client } from "./client.js";
import { ForgotPasswordPage } from "./ForgotPasswordPage.js";

// jsdom has no WebGL context; the shader is decorative.
vi.mock("@siqshift/shared/webgl-shader", () => ({ WebGLShader: () => null }));

const SENT_TEXT = "If an account uses that email, a link to set a new password is on its way.";

function clientFor(requestPasswordReset: Client["requestPasswordReset"]): Client {
  return { requestPasswordReset } as unknown as Client;
}

describe("the forgot password page", () => {
  it("explains the reset and offers the way back to sign in", () => {
    // Arrange
    render(<ForgotPasswordPage client={clientFor(vi.fn())} />);

    // Act
    const heading = screen.getByRole("heading", { name: "Reset your password" });

    // Assert
    expect(heading).toBeInTheDocument();
    expect(screen.getByText("Enter the email you sign in with and we will send you a link to set a new password.")).toBeInTheDocument();
    expect(screen.getByLabelText("Email")).toHaveFocus();
    expect(screen.getByRole("link", { name: "Back to sign in" })).toHaveAttribute("href", "/?sign-in");
  });

  it("asks for a link to the reset page on this site with the trimmed email", async () => {
    // Arrange
    const requestPasswordReset = vi.fn().mockResolvedValue(undefined);
    const person = userEvent.setup();
    render(<ForgotPasswordPage client={clientFor(requestPasswordReset)} />);

    // Act
    await person.type(screen.getByLabelText("Email"), "  alex@example.com  ");
    await person.click(screen.getByRole("button", { name: "Send reset link" }));

    // Assert
    expect(requestPasswordReset).toHaveBeenCalledExactlyOnceWith(
      "alex@example.com",
      new URL("/reset-password", window.location.origin).href,
    );
  });

  it("says the same thing once the request is sent, whatever the email", async () => {
    // Arrange
    const person = userEvent.setup();
    render(<ForgotPasswordPage client={clientFor(vi.fn().mockResolvedValue(undefined))} />);

    // Act
    await person.type(screen.getByLabelText("Email"), "nobody@example.com");
    await person.click(screen.getByRole("button", { name: "Send reset link" }));

    // Assert
    expect(await screen.findByRole("heading", { name: "Check your email" })).toBeInTheDocument();
    expect(screen.getByText(SENT_TEXT)).toBeInTheDocument();
    expect(screen.queryByLabelText("Email")).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Back to sign in" })).toHaveAttribute("href", "/?sign-in");
  });

  it.each([
    { label: "a client error", failure: new ClientError("transient", "Too many attempts. Wait a minute and try again."), shown: "Too many attempts. Wait a minute and try again." },
    { label: "any other error", failure: new Error("boom"), shown: "Something went wrong. Try again." },
  ])("keeps the form and shows the failure for $label", async ({ failure, shown }) => {
    // Arrange
    const person = userEvent.setup();
    render(<ForgotPasswordPage client={clientFor(vi.fn().mockRejectedValue(failure))} />);

    // Act
    await person.type(screen.getByLabelText("Email"), "alex@example.com");
    await person.click(screen.getByRole("button", { name: "Send reset link" }));

    // Assert
    expect(await screen.findByRole("alert")).toHaveTextContent(shown);
    expect(screen.getByRole("heading", { name: "Reset your password" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Send reset link" })).toBeEnabled();
  });

  it("disables the button while the request is in flight", async () => {
    // Arrange
    let finish: () => void = () => undefined;
    const requestPasswordReset = vi.fn().mockReturnValue(new Promise<void>((resolve) => { finish = resolve; }));
    const person = userEvent.setup();
    render(<ForgotPasswordPage client={clientFor(requestPasswordReset)} />);

    // Act
    await person.type(screen.getByLabelText("Email"), "alex@example.com");
    await person.click(screen.getByRole("button", { name: "Send reset link" }));

    // Assert
    expect(screen.getByRole("button", { name: "Sending…" })).toBeDisabled();
    finish();
    expect(await screen.findByRole("heading", { name: "Check your email" })).toBeInTheDocument();
  });
});
