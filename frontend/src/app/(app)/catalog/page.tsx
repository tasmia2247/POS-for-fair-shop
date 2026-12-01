"use client";

import { useState } from "react";
import { Require } from "@/components/app-shell";
import { CrudPage, useOptions } from "@/components/data";
import { Badge, Tabs } from "@/components/ui";
import type { Named } from "@/lib/types";

interface Unit extends Named { shortCode: string; baseUnitId: string | null; conversionFactor: string; allowDecimal: boolean }
interface Category extends Named { parentId: string | null }

export default function CatalogPage() {
  const [tab, setTab] = useState<"categories" | "brands" | "units">("categories");
  const categories = useOptions<Named>("/categories?pageSize=500", (c) => c.name);
  const units = useOptions<Named>("/units?pageSize=500", (u) => u.name);
  const status = { key: "status", header: "Status", render: (r: Named) => <Badge>{r.status}</Badge> };
  return (
    <Require any={["catalog.view"]}>
      <Tabs tabs={[{ key: "categories", label: "Categories" }, { key: "brands", label: "Brands" }, { key: "units", label: "Units of measurement" }]} value={tab} onChange={setTab} />
      {tab === "categories" && (
        <CrudPage<Category>
          title="Categories" description="Product categories; a category may sit under a parent category." endpoint="/categories"
          createPermission="catalog.manage" editPermission="catalog.manage"
          fields={[{ name: "name", label: "Category name", required: true }, { name: "parentId", label: "Parent category", type: "select", options: categories }]}
          columns={[
            { key: "name", header: "Category" },
            { key: "parentId", header: "Parent", render: (c) => categories.find((o) => o.value === c.parentId)?.label ?? "" },
            status,
          ]}
        />
      )}
      {tab === "brands" && (
        <CrudPage<Named>
          title="Brands" endpoint="/brands" createPermission="catalog.manage" editPermission="catalog.manage"
          fields={[{ name: "name", label: "Brand name", required: true, span: 2 }]}
          columns={[{ key: "name", header: "Brand" }, status]}
        />
      )}
      {tab === "units" && (
        <CrudPage<Unit>
          title="Units" description="Units of measurement with optional conversion to a base unit." endpoint="/units"
          createPermission="catalog.manage" editPermission="catalog.manage"
          fields={[
            { name: "name", label: "Unit name", required: true },
            { name: "shortCode", label: "Short code", required: true, hint: "Printed on receipts, e.g. KG" },
            { name: "baseUnitId", label: "Base unit", type: "select", options: units },
            { name: "conversionFactor", label: "Conversion factor", type: "number", required: true, default: "1", hint: "1 of this unit = factor × base unit" },
            { name: "allowDecimal", label: "Fractional quantities", type: "checkbox", placeholder: "Allow decimal quantities (e.g. 1.5 KG)", default: true },
          ]}
          columns={[
            { key: "name", header: "Unit" },
            { key: "shortCode", header: "Code" },
            { key: "conversion", header: "Conversion", render: (u) => (u.baseUnitId ? `1 = ${Number(u.conversionFactor)} × ${units.find((o) => o.value === u.baseUnitId)?.label ?? ""}` : "") },
            { key: "allowDecimal", header: "Decimals", render: (u) => (u.allowDecimal ? "Yes" : "Whole units only") },
            status,
          ]}
        />
      )}
    </Require>
  );
}
