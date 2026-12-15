import * as React from "react";
import {
  createSortedRowModel,
  rowSortingFeature,
  sortFns,
  tableFeatures,
  useTable,
  type ColumnDef,
  type RowData,
  type SortingState,
  type Updater,
} from "@tanstack/react-table";
import { useTranslation } from "react-i18next";
import { ArrowDown, ArrowUp, ArrowUpDown, Search } from "lucide-react";
import { Empty, EmptyDescription, EmptyMedia } from "@/components/ui/empty";
import { FilterPopover, type FilterConfig, type FilterFacet } from "@/components/ui/filter-popover";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { cn } from "@/lib/utils";

export const dataTableFeatures = tableFeatures({
  rowSortingFeature,
  sortedRowModel: createSortedRowModel(),
  sortFns,
});

export type DataTableColumnDef<TData extends RowData> = ColumnDef<typeof dataTableFeatures, TData, unknown>;
export type DataTableFacetFilter = FilterFacet;
export type DataTableFilterConfig = FilterConfig;

export interface DataTableProps<TData extends RowData> {
  data: TData[];
  columns: DataTableColumnDef<TData>[];
  sorting?: SortingState;
  onSortingChange?: (updater: Updater<SortingState>) => void;
  filterConfig?: DataTableFilterConfig;
  emptyMessage?: string;
  getRowId?: (row: TData, index: number) => string;
  className?: string;
}

const EMPTY_SORTING: SortingState = [];

/** Reusable Xenon-branded TanStack Table v9 with sortable headers and a single-icon filter popover + removable chips. */
export function DataTable<TData extends RowData>({
  data,
  columns,
  sorting: controlledSorting,
  onSortingChange: controlledOnSortingChange,
  filterConfig,
  emptyMessage,
  getRowId,
  className,
}: DataTableProps<TData>) {
  const { t } = useTranslation();
  const [internalSorting, setInternalSorting] = React.useState<SortingState>(EMPTY_SORTING);
  const sorting = controlledSorting ?? internalSorting;
  const onSortingChange = controlledOnSortingChange ?? setInternalSorting;

  const table = useTable({
    features: dataTableFeatures,
    data,
    columns,
    getRowId,
    state: { sorting },
    onSortingChange,
  });

  const rows = table.getRowModel().rows;

  return (
    <div className={cn("flex flex-col gap-3", className)}>
      {filterConfig && <FilterPopover config={filterConfig} />}

      {rows.length === 0 ? (
        <Empty>
          <EmptyMedia>
            <Search aria-hidden="true" />
          </EmptyMedia>
          <EmptyDescription>{emptyMessage ?? t("layout.noMatches")}</EmptyDescription>
        </Empty>
      ) : (
        <Table>
          <TableHeader>
            {table.getHeaderGroups().map((group) => (
              <TableRow key={group.id}>
                {group.headers.map((header) => {
                  const canSort = header.column.getCanSort();
                  const sorted = header.column.getIsSorted();
                  return (
                    <TableHead
                      key={header.id}
                      aria-sort={sorted === "asc" ? "ascending" : sorted === "desc" ? "descending" : undefined}
                    >
                      {header.isPlaceholder ? null : canSort ? (
                        <button
                          type="button"
                          onClick={header.column.getToggleSortingHandler()}
                          className="inline-flex cursor-pointer items-center gap-1.5 bg-transparent p-0 text-xs font-semibold uppercase tracking-wider text-xn-text-muted transition-colors hover:text-xn-text focus-visible:outline-2 focus-visible:outline-transparent focus-visible:shadow-[var(--xn-focus-ring)] [@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:min-w-11"
                        >
                          <table.FlexRender header={header} />
                          {sorted === "asc" ? (
                            <ArrowUp aria-hidden="true" className="h-3.5 w-3.5 text-xn-accent" />
                          ) : sorted === "desc" ? (
                            <ArrowDown aria-hidden="true" className="h-3.5 w-3.5 text-xn-accent" />
                          ) : (
                            <ArrowUpDown aria-hidden="true" className="h-3 w-3 opacity-50" />
                          )}
                        </button>
                      ) : (
                        <table.FlexRender header={header} />
                      )}
                    </TableHead>
                  );
                })}
              </TableRow>
            ))}
          </TableHeader>
          <TableBody>
            {rows.map((row) => (
              <TableRow key={row.id}>
                {row.getAllCells().map((cell) => (
                  <TableCell key={cell.id}>
                    <table.FlexRender cell={cell} />
                  </TableCell>
                ))}
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
    </div>
  );
}
