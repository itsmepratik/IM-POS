"use client";

import { useId, useState } from "react";
import { format } from "date-fns";
import { Download, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { toast } from "@/components/ui/use-toast";
import type { Item } from "./items-context";
import {
  ALL_EXPORT_FIELD_IDS,
  EXPORT_FIELD_GROUPS,
  buildInventoryCsv,
} from "./export-fields";

interface ExportButtonProps {
  /** Loads every item to export, not just the page on screen. */
  fetchItems: (options?: { ignoreFilters?: boolean }) => Promise<Item[]>;
  /** Number of items matching the current filters. */
  totalCount: number;
  /** When rows are ticked, only those are exported. */
  selectedIds?: string[];
}

const NO_SELECTION: string[] = [];

export default function ExportButton({
  fetchItems,
  totalCount,
  selectedIds = NO_SELECTION,
}: ExportButtonProps) {
  const [open, setOpen] = useState(false);
  const [isExporting, setIsExporting] = useState(false);
  const [fields, setFields] = useState(() => new Set(ALL_EXPORT_FIELD_IDS));
  const idPrefix = useId();

  const itemCount = selectedIds.length || totalCount;
  const itemLabel = `${itemCount} ${itemCount === 1 ? "item" : "items"}`;

  const openDialog = () => {
    setFields(new Set(ALL_EXPORT_FIELD_IDS));
    setOpen(true);
  };

  const setIncluded = (ids: string[], included: boolean) => {
    setFields((prev) => {
      const next = new Set(prev);
      ids.forEach((id) => (included ? next.add(id) : next.delete(id)));
      return next;
    });
  };

  const handleExport = async () => {
    setIsExporting(true);
    try {
      let items: Item[];
      if (selectedIds.length > 0) {
        // Ticked rows can come from pages or filters no longer on screen
        const wanted = new Set(selectedIds);
        items = (await fetchItems({ ignoreFilters: true })).filter((item) =>
          wanted.has(item.id),
        );
      } else {
        items = await fetchItems();
      }

      if (items.length === 0) {
        toast({
          title: "No items to export",
          description: "No items match your current filters.",
          variant: "destructive",
        });
        return;
      }

      // The byte order mark makes Excel read Arabic and other non-Latin text
      const blob = new Blob(["\uFEFF", buildInventoryCsv(items, fields)], {
        type: "text/csv;charset=utf-8;",
      });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `inventory_export_${format(new Date(), "yyyy-MM-dd")}.csv`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);

      toast({
        title: "Export successful",
        description: `${items.length} ${items.length === 1 ? "item" : "items"} exported.`,
      });
      setOpen(false);
    } catch (error) {
      console.error("Export error:", error);
      toast({
        title: "Export failed",
        description: "The inventory could not be loaded. Please try again.",
        variant: "destructive",
      });
    } finally {
      setIsExporting(false);
    }
  };

  return (
    <>
      <Button variant="outline" onClick={openDialog} className="rounded-[12px]">
        <Download className="mr-2 h-4 w-4" />
        Export
      </Button>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="flex max-h-[90vh] max-w-2xl flex-col">
          <DialogHeader>
            <DialogTitle>Export inventory</DialogTitle>
            <DialogDescription>
              {selectedIds.length > 0
                ? `Exports the ${itemLabel} you selected.`
                : `Exports all ${itemLabel} matching your current filters.`}{" "}
              Untick anything you don&apos;t need.
            </DialogDescription>
          </DialogHeader>

          <div className="flex items-center gap-2 text-sm">
            <span className="mr-auto text-muted-foreground">
              {fields.size} of {ALL_EXPORT_FIELD_IDS.length} columns selected
            </span>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => setIncluded(ALL_EXPORT_FIELD_IDS, true)}
            >
              Select all
            </Button>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => setIncluded(ALL_EXPORT_FIELD_IDS, false)}
            >
              Clear all
            </Button>
          </div>

          <div className="min-h-0 flex-1 space-y-5 overflow-y-auto pr-1">
            {EXPORT_FIELD_GROUPS.map((group) => {
              const ids = group.fields.map((field) => field.id);
              const included = ids.filter((id) => fields.has(id)).length;
              const groupId = `${idPrefix}-${group.label}`;
              return (
                <div key={group.label} role="group" aria-labelledby={groupId}>
                  <label className="mb-2 flex w-fit cursor-pointer items-center gap-2 text-sm font-semibold">
                    <Checkbox
                      checked={
                        included === ids.length
                          ? true
                          : included > 0
                            ? "indeterminate"
                            : false
                      }
                      onCheckedChange={(checked) =>
                        setIncluded(ids, checked === true)
                      }
                    />
                    <span id={groupId}>{group.label}</span>
                  </label>
                  <div className="grid grid-cols-1 gap-2 pl-6 sm:grid-cols-2">
                    {group.fields.map((field) => (
                      <label
                        key={field.id}
                        className="flex w-fit cursor-pointer items-center gap-2 text-sm"
                      >
                        <Checkbox
                          checked={fields.has(field.id)}
                          onCheckedChange={(checked) =>
                            setIncluded([field.id], checked === true)
                          }
                        />
                        {field.label}
                      </label>
                    ))}
                  </div>
                </div>
              );
            })}
          </div>

          <DialogFooter className="gap-2">
            <Button
              variant="outline"
              onClick={() => setOpen(false)}
              disabled={isExporting}
            >
              Cancel
            </Button>
            <Button
              onClick={handleExport}
              disabled={isExporting || fields.size === 0 || itemCount === 0}
            >
              {isExporting ? (
                <Loader2 className="mr-2 h-4 w-4 animate-spin" />
              ) : (
                <Download className="mr-2 h-4 w-4" />
              )}
              {isExporting ? "Exporting..." : `Export ${itemLabel}`}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
