import { beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Item } from "@/lib/services/inventoryService";
import ExportButton from "./export-button";
import { ALL_EXPORT_FIELD_IDS } from "./export-fields";

const { toast } = vi.hoisted(() => ({ toast: vi.fn() }));
vi.mock("@/components/ui/use-toast", () => ({ toast }));

const items = ["a", "b"].map((id) => ({ id, name: `Item ${id}` }) as Item);
let exported: Blob | undefined;

beforeEach(() => {
  cleanup();
  toast.mockClear();
  exported = undefined;
  URL.createObjectURL = vi.fn((blob: Blob) => {
    exported = blob;
    return "blob:test";
  }) as typeof URL.createObjectURL;
  URL.revokeObjectURL = vi.fn();
});

const readBlob = (blob: Blob) =>
  new Promise<string>((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.readAsText(blob);
  });

const isTicked = (box: HTMLElement) => box.getAttribute("aria-checked") === "true";

describe("ExportButton", () => {
  it("starts with every column ticked and exports only what stays ticked", async () => {
    const user = userEvent.setup();
    const fetchItems = vi.fn().mockResolvedValue(items);
    render(<ExportButton fetchItems={fetchItems} totalCount={2} />);
    await user.click(screen.getByRole("button", { name: "Export" }));

    const boxes = screen.getAllByRole("checkbox");
    expect(boxes.length).toBeGreaterThan(ALL_EXPORT_FIELD_IDS.length);
    expect(boxes.every(isTicked)).toBe(true);

    await user.click(screen.getByRole("button", { name: "Clear all" }));
    expect(
      (screen.getByRole("button", { name: "Export 2 items" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);

    await user.click(screen.getByRole("checkbox", { name: "Name" }));
    await user.click(screen.getByRole("button", { name: "Export 2 items" }));
    await waitFor(() => expect(exported).toBeDefined());
    expect((await readBlob(exported!)).replace("\uFEFF", "")).toBe(
      "Name\r\nItem a\r\nItem b",
    );
  });

  it("exports only the ticked rows, whatever the filters", async () => {
    const user = userEvent.setup();
    const fetchItems = vi.fn().mockResolvedValue(items);
    render(
      <ExportButton fetchItems={fetchItems} totalCount={50} selectedIds={["b"]} />,
    );
    await user.click(screen.getByRole("button", { name: "Export" }));
    await user.click(screen.getByRole("button", { name: "Export 1 item" }));
    await waitFor(() => expect(exported).toBeDefined());
    expect(fetchItems).toHaveBeenCalledWith({ ignoreFilters: true });
    const csv = await readBlob(exported!);
    expect(csv).toContain("Item b");
    expect(csv).not.toContain("Item a");
  });

  it("reports a failed load instead of exporting an empty file", async () => {
    const user = userEvent.setup();
    vi.spyOn(console, "error").mockImplementation(() => {});
    render(
      <ExportButton
        fetchItems={vi.fn().mockRejectedValue(new Error("offline"))}
        totalCount={2}
      />,
    );
    await user.click(screen.getByRole("button", { name: "Export" }));
    await user.click(screen.getByRole("button", { name: "Export 2 items" }));
    await waitFor(() =>
      expect(toast).toHaveBeenCalledWith(
        expect.objectContaining({ title: "Export failed" }),
      ),
    );
    expect(exported).toBeUndefined();
  });
});
