import { type NotificationPreferences, notificationTypes } from "@agentflow/shared";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { NotificationSettingsForm } from "../src/pages/NotificationSettings.tsx";

afterEach(cleanup);

const settings = (over: Partial<NotificationPreferences> = {}): NotificationPreferences => ({
  preferences: notificationTypes.map((type) => ({ type, inApp: true, email: true })),
  emailAvailable: true,
  email: { address: "me@example.test", verified: true },
  ...over,
});
const show = (value: NotificationPreferences) => {
  const on = { toggle: vi.fn(), set: vi.fn(), verify: vi.fn(), remove: vi.fn() };
  const view = render(
    <NotificationSettingsForm
      settings={value}
      onToggle={on.toggle}
      onSetEmail={on.set}
      onVerify={on.verify}
      onRemoveEmail={on.remove}
    />,
  );
  return { on, view };
};

it("shows both channels for every event, reports changes and is accessible", async () => {
  const { on, view } = show(settings());
  expect(screen.getAllByRole("checkbox")).toHaveLength(notificationTypes.length * 2);
  await userEvent.click(screen.getByRole("checkbox", { name: "Task funded in app" }));
  expect(on.toggle).toHaveBeenLastCalledWith("funded", { inApp: false });
  await userEvent.click(screen.getByRole("checkbox", { name: "Deadline extended by email" }));
  expect(on.toggle).toHaveBeenLastCalledWith("deadline_extended", { email: false });
  await userEvent.click(screen.getByRole("button", { name: "Remove email" }));
  expect(on.remove).toHaveBeenCalled();
  expect((await axe(view.container)).violations).toEqual([]);
});

it("asks for the code and keeps email toggles off until confirmed", async () => {
  const { on } = show(settings({ email: { address: "me@example.test", verified: false } }));
  const box = screen.getByRole("checkbox", { name: "Task funded by email" }) as HTMLInputElement;
  expect(box.disabled).toBe(true);
  await userEvent.type(screen.getByLabelText("Confirmation code"), " ABC123 ");
  await userEvent.click(screen.getByRole("button", { name: "Confirm email" }));
  expect(on.verify).toHaveBeenCalledWith("ABC123");
});

it("adds an address, or says email is unavailable", async () => {
  const { on } = show(settings({ email: null }));
  await userEvent.type(screen.getByLabelText("Email address"), "new@example.test");
  await userEvent.click(screen.getByRole("button", { name: "Send confirmation code" }));
  expect(on.set).toHaveBeenCalledWith("new@example.test");
  cleanup();
  show(settings({ email: null, emailAvailable: false }));
  expect(screen.queryByLabelText("Email address")).toBeNull();
  expect(screen.getByText(/not set up on this site/)).toBeTruthy();
});
