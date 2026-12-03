import { render, screen } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { ClientError, type Client } from "./client.js";
import { ResetPasswordPage } from "./ResetPasswordPage.js";

// jsdom has no WebGL context; the shader is decorative.
vi.mock("@siqshift/shared/webgl-shader", () => ({ WebGLShader: () => null }));

const TOKEN = "reset-token-1";
const NEW_PASSWORD = "a-new-long-password";

function clientFor(resetPassword: Client["resetPassword"]): Client {
  return { resetPassword } as unknown as Client;
}

async function submitNewPassword(person: ReturnType<typeof userEvent.setup>) {
  await person.type(screen.getByLabelText("New password"), NEW_PASSWORD);
  await person.click(screen.getByRole("button", { name: "Set password" }));
}

function expectDeadLinkView() {
  expect(screen.getByRole("heading", { name: "This link no longer works" })).toBeInTheDocument();
  expect(screen.getByText("Reset links work once and expire after a while. Ask for a new one.")).toBeInTheDocument();
  expect(screen.getByRole("link", { name: "Send a new link" })).toHaveAttribute("href", "/forgot-password");
  expect(screen.queryByLabelText("New password")).not.toBeInTheDocument();
}

describe("the reset password page", () => {
  it("asks for a new password of at least 8 characters when the link brought a token", () => {
    // Arrange
    render(<ResetPasswordPage client={clientFor(vi.fn())} token={TOKEN} />);

    // Act
    const field = screen.getByLabelText("New password");

    // Assert
    expect(screen.getByRole("heading", { name: "Set a new password" })).toBeInTheDocument();
    expect(screen.getByText("Choose a password of at least 8 characters.")).toBeInTheDocument();
    expect(field).toHaveAttribute("type", "password");
    expect(field).toHaveAttribute("autocomplete", "new-password");
    expect(field).toHaveAttribute("minlength", "8");
    expect(field).toBeRequired();
  });

  it("sets the new password with the token and offers sign-in", async () => {
    // Arrange
    const resetPassword = vi.fn().mockResolvedValue(undefined);
    const person = userEvent.setup();
    render(<ResetPasswordPage client={clientFor(resetPassword)} token={TOKEN} />);

    // Act
    await submitNewPassword(person);

    // Assert
    expect(resetPassword).toHaveBeenCalledExactlyOnceWith({ token: TOKEN, newPassword: NEW_PASSWORD });
    expect(await screen.findByRole("heading", { name: "Your password is set" })).toBeInTheDocument();
    expect(screen.getByText("Sign in with your new password.")).toBeInTheDocument();
    const signIn = screen.getByRole("link", { name: "Sign in" });
    expect(signIn).toHaveAttribute("href", "/?sign-in");
    expect(signIn).toHaveClass("primary");
    expect(screen.queryByLabelText("New password")).not.toBeInTheDocument();
  });

  it("keeps the token and the password out of the page beyond the input", async () => {
    // Arrange
    const person = userEvent.setup();
    const { container } = render(<ResetPasswordPage client={clientFor(vi.fn().mockResolvedValue(undefined))} token={TOKEN} />);

    // Act
    await person.type(screen.getByLabelText("New password"), NEW_PASSWORD);

    // Assert
    expect(container.textContent).not.toContain(TOKEN);
    expect(container.innerHTML).not.toContain(TOKEN);
    expect(container.textContent).not.toContain(NEW_PASSWORD);
    await person.click(screen.getByRole("button", { name: "Set password" }));
    await screen.findByRole("heading", { name: "Your password is set" });
    expect(container.innerHTML).not.toContain(NEW_PASSWORD);
  });

  it("shows the dead-link view with no password field when the address carried no usable token", () => {
    // Arrange
    render(<ResetPasswordPage client={clientFor(vi.fn())} token={undefined} />);

    // Act and Assert
    expectDeadLinkView();
  });

  it("switches to the dead-link view when the server says the token is expired or used", async () => {
    // Arrange
    const resetPassword = vi.fn().mockRejectedValue(new ClientError("auth", "This reset link has expired or was already used."));
    const person = userEvent.setup();
    render(<ResetPasswordPage client={clientFor(resetPassword)} token={TOKEN} />);

    // Act
    await submitNewPassword(person);

    // Assert
    expect(await screen.findByRole("heading", { name: "This link no longer works" })).toBeInTheDocument();
    expectDeadLinkView();
  });

  it.each([
    { label: "a password the rules refuse", failure: new ClientError("validation", "Choose a password of at least 8 characters.") },
    { label: "a rate limit", failure: new ClientError("transient", "Too many attempts. Wait a minute and try again.") },
  ])("keeps the form and shows the message for $label", async ({ failure }) => {
    // Arrange
    const person = userEvent.setup();
    render(<ResetPasswordPage client={clientFor(vi.fn().mockRejectedValue(failure))} token={TOKEN} />);

    // Act
    await submitNewPassword(person);

    // Assert
    expect(await screen.findByRole("alert")).toHaveTextContent(failure.message);
    expect(screen.getByRole("heading", { name: "Set a new password" })).toBeInTheDocument();
    expect(screen.getByLabelText("New password")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Set password" })).toBeEnabled();
  });

  it("shows a generic message for an error that is not the client's", async () => {
    // Arrange
    const person = userEvent.setup();
    render(<ResetPasswordPage client={clientFor(vi.fn().mockRejectedValue(new Error("boom")))} token={TOKEN} />);

    // Act
    await submitNewPassword(person);

    // Assert
    expect(await screen.findByRole("alert")).toHaveTextContent("Something went wrong. Try again.");
  });

  it("disables the button while the password is being saved", async () => {
    // Arrange
    let finish: () => void = () => undefined;
    const resetPassword = vi.fn().mockReturnValue(new Promise<void>((resolve) => { finish = resolve; }));
    const person = userEvent.setup();
    render(<ResetPasswordPage client={clientFor(resetPassword)} token={TOKEN} />);

    // Act
    await submitNewPassword(person);

    // Assert
    expect(screen.getByRole("button", { name: "Saving…" })).toBeDisabled();
    finish();
    expect(await screen.findByRole("heading", { name: "Your password is set" })).toBeInTheDocument();
  });
});
