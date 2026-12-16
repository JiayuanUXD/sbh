import { beforeEach, describe, expect, it, vi } from "vitest";

const payloadState = vi.hoisted(() => ({
  query: vi.fn<(sql: string, values: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>>(),
  find: vi.fn<
    (params: Record<string, unknown>) => Promise<Record<string, unknown>>
  >(),
  findByID:
    vi.fn<
      (params: Record<string, unknown>) => Promise<Record<string, unknown>>
    >(),
}));

vi.mock("payload", () => ({
  getPayload: async () => ({
    find: payloadState.find,
    findByID: payloadState.findByID,
    db: { pool: { query: payloadState.query } },
  }),
}));

vi.mock("@/payload.config", () => ({ default: {} }));

import {
  createPayloadSupplyAdapter,
  createSearchContext,
  getHomepage,
  parseSearchInput,
  searchBuildingsFiltered,
} from "@/domain/public-catalog";
import {
  DISTRICT_JINGAN,
  CITY_SHANGHAI,
  makeBuilding,
  makeHomepageAdapter,
  makeListing,
  makeArea,
} from "./helpers/opt035-fixtures";

function listing(id: number): Record<string, unknown> {
  return {
    id,
    slug: `listing-${id}`,
    title: `房源 ${id}`,
    listingType: "traditional-office",
    publicationStatus: "published",
    reviewStatus: "approved",
    supplyVisibilityHold: "normal",
    gallery: [{ image: 1 }, { image: 2 }, { image: 3 }],
    // OPT-034 起供给商户直接读 listings.merchant，不再经关系表解析。
    merchant: {
      id: 50,
      status: "active",
      qualificationStatus: "valid",
      qualificationExpiresAt: "2027-01-01T00:00:00.000Z",
      serviceCities: [{ id: 100 }],
    },
    building: {
      id: 10,
      city: { id: 100, status: "active" },
      district: { id: 101, status: "active" },
    },
  };
}

function building(id: number): Record<string, unknown> {
  return {
    id,
    slug: `building-${id}`,
    name: `Building ${id}`,
    status: "published",
    operationalStatus: "active",
    updatedAt: "2026-08-13T00:00:00.000Z",
    city: { id: 100, slug: "shanghai", name: "上海市", status: "active" },
    district: { id: 101, slug: "jing-an", name: "静安区", status: "active" },
    businessDistrict: {
      id: 102,
      slug: "nanjing-west-road",
      name: "南京西路商圈",
      status: "active",
    },
    nearestMetro: {
      id: 103,
      slug: "west-nanjing-road",
      name: "南京西路站",
      status: "active",
    },
  };
}

describe("Payload public catalog supply adapter", () => {
  beforeEach(() => {
    payloadState.find.mockReset();
    payloadState.findByID.mockReset();
    payloadState.query.mockReset();
  });

  it("首页楼盘概览只回捞可见商圈代表封面，完整计数不水合全城", async () => {
    const adapter = createPayloadSupplyAdapter();
    expect(adapter.findHomepageBuildingOverview).toBeTypeOf("function");
    const city = CITY_SHANGHAI;
    payloadState.query.mockResolvedValue({ rows: [
      { id: 1, slug: "one", name: "一号楼", city, area_slug: "visible", cover_id: 9001 },
      { id: 2, slug: "two", name: "二号楼", city, area_slug: "visible", cover_id: 9001 },
      { id: 3, slug: "three", name: "三号楼", city, area_slug: "hidden", cover_id: 9001 },
      { id: 4, slug: "four", name: "四号楼", city: { ...city, type: "district" }, area_slug: "visible", cover_id: 9001 },
    ] });
    payloadState.find.mockResolvedValue({ docs: [makeBuilding({ id: 1, businessDistrict: makeArea({ id: 21, slug: "visible" }) })] });
    const result = await adapter.findHomepageBuildingOverview!(createSearchContext("shanghai"), ["visible"]);
    expect(result.count).toBe(3);
    expect(result.areas).toEqual([{ slug: "visible", names: ["一号楼", "二号楼"] }]);
    expect(result.representatives.map(doc => doc.id)).toEqual([1]);
    expect(payloadState.find).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      collection: "buildings", where: expect.objectContaining({ id: { in: [1] } }),
    }));
  });

  it("代表封面仍经原媒体 mapper 验证，首个无效时继续选择下一个楼盘", async () => {
    const area = makeArea({ id: 21, slug: "visible" });
    payloadState.query.mockResolvedValue({ rows: [1, 2].map(id => ({
      id, slug: `building-${id}`, name: `楼盘${id}`, city: CITY_SHANGHAI, area_slug: area.slug, cover_id: 9001,
    })) });
    payloadState.find.mockResolvedValueOnce({ docs: [makeBuilding({ id: 1, businessDistrict: area, coverImage: null })] })
      .mockResolvedValueOnce({ docs: [makeBuilding({ id: 2, businessDistrict: area })] });
    const result = await createPayloadSupplyAdapter().findHomepageBuildingOverview!(createSearchContext("shanghai"), [area.slug]);
    expect(result.representatives.map(doc => doc.id)).toEqual([2]);
    expect(result.areas[0].names).toEqual(["楼盘1", "楼盘2"]);
    expect(payloadState.find).toHaveBeenCalledTimes(2);
  });

  it("首页楼盘概览按 recommended_order 升序选出代表楼盘名与封面候选", async () => {
    const area = makeArea({ id: 21, slug: "visible" });
    payloadState.query.mockResolvedValue({ rows: [
      { id: 1, slug: "building-1", name: "普通新更新楼盘", city: CITY_SHANGHAI, area_slug: area.slug, cover_id: 9001, recommended_order: 10 },
      { id: 2, slug: "building-2", name: "置顶推荐楼盘", city: CITY_SHANGHAI, area_slug: area.slug, cover_id: 9002, recommended_order: 1 },
    ] });
    payloadState.find.mockResolvedValueOnce({ docs: [makeBuilding({ id: 2, name: "置顶推荐楼盘", businessDistrict: area })] });
    const result = await createPayloadSupplyAdapter().findHomepageBuildingOverview!(createSearchContext("shanghai"), [area.slug]);
    expect(result.areas[0].names).toEqual(["置顶推荐楼盘", "普通新更新楼盘"]);
    expect(result.representatives.map(doc => doc.id)).toEqual([2]);
    expect(payloadState.find).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      collection: "buildings", where: expect.objectContaining({ id: { in: [2] } }),
    }));
  });

  it("详情页局部推荐候选按商圈或行政区直接执行 SQL，不扫描整城房源", async () => {
    const adapter = createPayloadSupplyAdapter();
    expect(adapter.findRecommendationCandidates).toBeTypeOf("function");
    payloadState.query.mockResolvedValue({ rows: [{
      id: 1010,
      listing_type: "traditional-office",
      business_type: "lease",
      area: 160,
      price_amount: 8.5,
      price_unit: "rmb-sqm-day",
      district_id: 1,
      business_district_id: 10,
    }] });
    const ctx = createSearchContext("shanghai", new Date("2026-10-12T00:00:00Z"), "lease");
    const candidates = await adapter.findRecommendationCandidates!(
      { businessDistrictId: 10, districtId: 1, buildingId: 99 },
      ctx,
    );
    expect(candidates).toEqual([{
      id: 1010,
      listingType: "traditional-office",
      businessType: "lease",
      area: 160,
      priceAmount: 8.5,
      priceUnit: "rmb-sqm-day",
      buildingDistrictId: 1,
      buildingBusinessDistrictId: 10,
    }]);
    expect(payloadState.find).not.toHaveBeenCalled();
    const [sql, values] = payloadState.query.mock.calls[0];
    expect(sql).toContain("b.business_district_id = $5");
    expect(sql).toContain("LIMIT 1000");
    expect(values).toEqual([ctx.asOf, null, "shanghai", "lease", 10]);
  });

  it("目录在数据库分页，返回全量计数而不枚举展示文档", async () => {
    const adapter = createPayloadSupplyAdapter();
    expect(adapter.findListingPage).toBeTypeOf("function");
    payloadState.query.mockResolvedValue({ rows: [{ ids: [57500], total: 57545, filtered: false }] });
    const input = { ...parseSearchInput(new URLSearchParams()), page: 50 };
    const page = await adapter.findListingPage!(input, createSearchContext("shanghai", undefined, "lease"));
    expect(page.ids).toEqual([57500]);
    expect(page.pagination.totalDocs).toBe(57545);
    // 真实 2398 页，对外封顶 50（OPT-128）
    expect(page.pagination.totalPages).toBe(50);
    expect(page.pagination.capped).toBe(true);
    expect(payloadState.find).not.toHaveBeenCalled();
    const [sql, values] = payloadState.query.mock.calls[0];
    expect(sql).toContain("LIMIT");
    expect(sql).toContain("OFFSET");
    expect(values).toContain(49 * 24);
    expect(sql).toContain("m.qualification_expires_at >= $1");
    expect(sql).toContain("rep.supply_paused = true");
  });

  it("数据库 facet 返回分组计数，不扫描全部候选", async () => {
    const adapter = createPayloadSupplyAdapter();
    expect(adapter.findListingFacets).toBeTypeOf("function");
    const facets = { districts: [], businessAreas: [], listingTypes: [], buildingForms: [], rentUnits: [], totalDocs: 57545 };
    payloadState.query.mockResolvedValue({ rows: [{ facets }] });
    expect(await adapter.findListingFacets!(parseSearchInput(new URLSearchParams()), createSearchContext("shanghai"))).toEqual(facets);
    expect(payloadState.find).not.toHaveBeenCalled();
  });

  it("首页按类型聚合并只读取附近候选 ID / 坐标，与楼盘聚合使用同一资格", async () => {
    payloadState.query.mockResolvedValueOnce({ rows: [
      { type: "traditional-office", cnt: 57544, cover_id: 1 },
      { type: null, cnt: 1, cover_id: 2 },
    ] }).mockResolvedValueOnce({ rows: [{ id: 1, slug: "listing-1", latitude: 31.234567, longitude: 121.456789 }] });
    const ctx = createSearchContext("shanghai", new Date("2026-10-11T15:00:00Z"), "lease");
    const aggregate = await createPayloadSupplyAdapter().findHomepageListingAggregate!([10], ctx, true);
    expect(aggregate.count).toBe(57545);
    expect(aggregate.types[0]).toEqual({ type: "traditional-office", count: 57544, coverId: 1 });
    expect(aggregate.nearbyCandidates).toEqual([{ id: 1, slug: "listing-1",
      coordinates: { latitude: 31.2346, longitude: 121.4568 } }]);
    expect(payloadState.find).not.toHaveBeenCalled();
    for (const [sql, values] of payloadState.query.mock.calls) {
      expect(values).toEqual([ctx.asOf, [10], "shanghai", "lease"]);
      expect(sql).toContain("m.qualification_expires_at >= $1");
      expect(sql).toContain("mr.path = 'serviceCities'");
      expect(sql).toContain("rep.supply_paused = true");
      expect(sql).not.toContain("gallery");
    }
  });

  it("首页没有城市中心时不读取坐标集合，空楼盘不打 SQL", async () => {
    payloadState.query.mockResolvedValue({ rows: [] });
    const adapter = createPayloadSupplyAdapter();
    expect(await adapter.findHomepageListingAggregate!([], createSearchContext("shanghai"), true))
      .toEqual({ count: 0, types: [], nearbyCandidates: [] });
    expect(payloadState.query).not.toHaveBeenCalled();
    await adapter.findHomepageListingAggregate!([10], createSearchContext("shanghai"), false);
    expect(payloadState.query).toHaveBeenCalledTimes(1);
  });

  it("扫描浅层房源并按唯一关系 ID 批量回填，保留精筛和完整行", async () => {
    const raw = listing(1);
    payloadState.find.mockImplementation(async (params) => {
      if (params.collection === "listing-reports") return { docs: [] };
      if (params.collection === "buildings") return { docs: [building(10)] };
      if (params.collection === "merchants") return { docs: [raw.merchant] };
      return { docs: [1, 2].map(id => ({ ...raw, id, slug: `listing-${id}`, building: 10, merchant: 50 })),
        totalPages: 1, hasNextPage: false, nextPage: null };
    });
    const result = await createPayloadSupplyAdapter().scanEffectiveListingsPage!(
      parseSearchInput(new URLSearchParams()), createSearchContext("shanghai"), 1);
    expect(result.rows.map(row => row.id)).toEqual([1, 2]);
    expect(result.rows[0].district?.slug).toBe("jing-an");
    const queries = payloadState.find.mock.calls.map(([query]) => query);
    expect(queries.find(query => query.collection === "listings")).toMatchObject({ depth: 0 });
    expect(queries.filter(query => query.collection === "buildings")).toEqual([
      expect.objectContaining({ depth: 1, where: { id: { in: [10] } }, limit: 1, pagination: false }),
    ]);
    expect(queries.filter(query => query.collection === "merchants")).toEqual([
      expect.objectContaining({ depth: 0, where: { id: { in: [50] } }, limit: 1, pagination: false }),
    ]);
  });

  it("批量关系缺失不把裸 ID 当成合格供给", async () => {
    payloadState.find.mockImplementation(async (params) => ({
      docs: params.collection === "listings" ? [{ ...listing(1), building: 10, merchant: 50 }] : [],
      totalPages: 1, hasNextPage: false, nextPage: null,
    }));
    const result = await createPayloadSupplyAdapter().scanEffectiveListingsPage!(
      parseSearchInput(new URLSearchParams()), createSearchContext("shanghai"), 1);
    expect(result.rows).toEqual([]);
  });

  it("已知总页数的后续页不重复计数，并检查最后一页之后无遗漏", async () => {
    payloadState.find.mockImplementation(async (params) => {
      if (params.collection === "listing-reports" || params.limit === 1) return { docs: [] };
      return { docs: Array.from({ length: 1000 }, (_, i) => listing(i + 1001)),
        hasNextPage: false, nextPage: null, totalPages: 1 };
    });
    const result = await createPayloadSupplyAdapter().scanEffectiveListingsPage!(
      parseSearchInput(new URLSearchParams()), createSearchContext("shanghai"), 2, 2);
    expect(result.rows).toHaveLength(1000);
    expect(result).toMatchObject({ totalPages: 2, nextPage: null });
    const queries = payloadState.find.mock.calls.map(([query]) => query).filter(query => query.collection === "listings");
    expect(queries[0]).toMatchObject({ page: 2, limit: 1000, pagination: false });
    expect(queries[1]).toMatchObject({ page: 2001, limit: 1, depth: 0, select: {}, pagination: false });
  });

  it("扫描期间新增下一页时拒绝返回截断结果", async () => {
    payloadState.find.mockImplementation(async (params) => {
      if (params.collection === "listing-reports") return { docs: [] };
      return { docs: [listing(1)], hasNextPage: false, nextPage: null, totalPages: 1 };
    });
    await expect(createPayloadSupplyAdapter().scanEffectiveListingsPage!(
      parseSearchInput(new URLSearchParams()), createSearchContext("shanghai"), 1, 1))
      .rejects.toThrow("房源扫描总页数发生变化");
  });

  it("非末页粗筛候选不足一页时拒绝返回部分结果", async () => {
    payloadState.find.mockImplementation(async (params) => ({ docs: params.collection === "listings" ? [listing(1)] : [] }));
    await expect(createPayloadSupplyAdapter().scanEffectiveListingsPage!(
      parseSearchInput(new URLSearchParams()), createSearchContext("shanghai"), 2, 3))
      .rejects.toThrow("房源扫描分页缺少粗筛候选");
  });

  it("首页统计完整分页读取资格标识，不展开媒体或摘要", async () => {
    payloadState.find.mockImplementation(async (params) => ({
      docs: [building(Number(params.page))],
      hasNextPage: params.page === 1,
      nextPage: params.page === 1 ? 2 : null,
      totalPages: 2,
    }));
    const adapter = createPayloadSupplyAdapter();
    const docs = await adapter.findEffectiveBuildingIdentities!(createSearchContext("shanghai"));
    expect(docs.map(doc => doc.id)).toEqual([1, 2]);
    for (const [query] of payloadState.find.mock.calls) {
      expect(query).toMatchObject({ collection: "buildings", depth: 1, limit: 500 });
      expect(query.select).toEqual({ slug: true, name: true, status: true,
        operationalStatus: true, deletedAt: true, city: true, district: true });
      expect(query.populate).toEqual({ locations: { name: true, slug: true, type: true, status: true } });
      expect(query.where).toMatchObject({ "city.slug": { equals: "shanghai" },
        "city.status": { equals: "active" }, "district.status": { equals: "active" } });
    }
  });

  it("首页统计缺页时拒绝返回部分楼盘", async () => {
    payloadState.find.mockResolvedValue({ docs: [building(1)], hasNextPage: true, nextPage: 3, totalPages: 3 });
    await expect(createPayloadSupplyAdapter().findEffectiveBuildingIdentities!(createSearchContext("shanghai")))
      .rejects.toThrow("公开楼盘目录分页未连续推进");
  });

  // OPT-034：精筛不再批量查 listing-merchant-relations，商户直接读已展开的
  // listing.merchant（depth 由粗筛查询保证）。用例改为断言这一点——mock 里干脆
  // 不接 listing-merchant-relations 分支，一旦精筛又悄悄查关系表就会直接抛错。
  it("fine-filters directly off listing.merchant, never queries the relation table", async () => {
    payloadState.find.mockImplementation(async (params) => {
      if (params.collection === "listing-reports") {
        return { docs: [], hasNextPage: false, nextPage: null };
      }
      if (params.collection === "listings") {
        return {
          docs: [listing(1), listing(2)],
          hasNextPage: false,
          nextPage: null,
        };
      }
      throw new Error(`unexpected collection ${String(params.collection)}`);
    });

    const adapter = createPayloadSupplyAdapter();
    const docs = await adapter.findEffectiveListings(
      parseSearchInput(new URLSearchParams()),
      createSearchContext("shanghai", new Date("2026-07-30T00:00:00.000Z")),
    );

    expect(docs.map((doc) => doc.id)).toEqual([1, 2]);
    expect(
      payloadState.find.mock.calls.some(
        ([params]) => params.collection === "listing-merchant-relations",
      ),
    ).toBe(false);
  });

  it("caps a broad coarse candidate scan at an explicit production limit", async () => {
    payloadState.find.mockImplementation(async (params) => {
      if (params.collection === "listing-reports") {
        return { docs: [], hasNextPage: false, nextPage: null };
      }
      if (params.collection === "listings") {
        const page = typeof params.page === "number" ? params.page : 1;
        return {
          docs: Array.from({ length: 200 }, (_, index) =>
            listing((page - 1) * 200 + index + 1),
          ),
          hasNextPage: true,
          nextPage: page + 1,
        };
      }
      throw new Error(`unexpected collection ${String(params.collection)}`);
    });

    const adapter = createPayloadSupplyAdapter();
    await adapter.findEffectiveListings(
      parseSearchInput(new URLSearchParams()),
      createSearchContext("shanghai", new Date("2026-07-30T00:00:00.000Z")),
    );

    expect(
      payloadState.find.mock.calls.filter(
        ([params]) => params.collection === "listings",
      ),
    ).toHaveLength(5);
  });

  it.each([
    ["楼盘名称", "静安嘉里中心", "name"],
    ["行政区", "静安区", "district.name"],
    ["商圈", "南京西路商圈", "businessDistrict.name"],
    ["地铁站", "南京西路站", "nearestMetro.name"],
  ] as const)(
    "用受控楼盘关联查询命中%s后返回有效房源",
    async (_label, keyword, field) => {
      payloadState.find.mockImplementation(async (params) => {
        if (params.collection === "buildings") {
          const where = params.where as Record<string, unknown>;
          const alternatives = where.or as readonly Record<string, unknown>[];
          expect(alternatives).toEqual(
            expect.arrayContaining([{ [field]: { contains: keyword } }]),
          );
          expect(params).toEqual(
            expect.objectContaining({ depth: 0, limit: 1000 }),
          );
          return { docs: [{ id: 10 }], hasNextPage: false, nextPage: null };
        }
        if (params.collection === "listing-reports") {
          return { docs: [], hasNextPage: false, nextPage: null };
        }
        if (params.collection === "listings") {
          const where = params.where as Record<string, unknown>;
          expect(where.and).toEqual(
            expect.arrayContaining([
              {
                or: [
                  { title: { contains: keyword } },
                  { building: { in: [10] } },
                ],
              },
            ]),
          );
          return { docs: [listing(1)], hasNextPage: false, nextPage: null };
        }
        throw new Error(`unexpected collection ${String(params.collection)}`);
      });

      const adapter = createPayloadSupplyAdapter();
      const docs = await adapter.findEffectiveListings(
        parseSearchInput(new URLSearchParams({ q: keyword })),
        createSearchContext("shanghai", new Date("2026-07-30T00:00:00.000Z")),
      );

      expect(docs.map((doc) => doc.id)).toEqual([1]);
    },
  );

  it("关键词命中超过 1000 个楼盘时按 ID 分页收集全部关联候选", async () => {
    const ids = Array.from({ length: 1001 }, (_, index) => index + 1);
    payloadState.find.mockImplementation(async (params) => {
      if (params.collection === "buildings") {
        expect(params).toMatchObject({
          depth: 0,
          select: {},
          limit: 1000,
          sort: "id",
        });
        expect(params.where).toMatchObject({
          "city.slug": { equals: "shanghai" },
        });
        const first = params.page === 1;
        return {
          docs: (first ? ids.slice(0, 1000) : ids.slice(1000)).map((id) => ({
            id,
          })),
          hasNextPage: first,
          nextPage: first ? 2 : null,
        };
      }
      if (params.collection === "listing-reports")
        return { docs: [], hasNextPage: false };
      if (params.collection === "listings") {
        expect(params.where).toMatchObject({
          and: [
            {
              or: [{ title: { contains: "静安" } }, { building: { in: ids } }],
            },
          ],
        });
        return {
          docs: [
            {
              ...listing(1),
              building: { ...(listing(1).building as object), id: 1001 },
            },
          ],
          hasNextPage: false,
        };
      }
      throw new Error(`unexpected collection ${String(params.collection)}`);
    });
    const rows = await createPayloadSupplyAdapter().scanEffectiveListings!(
      parseSearchInput(new URLSearchParams({ q: "静安" })),
      createSearchContext("shanghai", new Date("2026-07-30T00:00:00.000Z")),
    );
    expect(rows.map((row) => row.buildingId)).toEqual([1001]);
    expect(
      payloadState.find.mock.calls
        .filter(([params]) => params.collection === "buildings")
        .map(([params]) => params.page),
    ).toEqual([1, 2]);
  });

  it.each([null, 1, 3])(
    "关键词楼盘分页 nextPage=%s 时拒绝返回不完整候选",
    async (nextPage) => {
      payloadState.find.mockImplementation(async (params) => {
        if (params.collection === "listing-reports")
          return { docs: [], hasNextPage: false };
        if (params.collection === "buildings")
          return { docs: [{ id: 1 }], hasNextPage: true, nextPage };
        throw new Error(`unexpected collection ${String(params.collection)}`);
      });
      await expect(
        createPayloadSupplyAdapter().scanEffectiveListings!(
          parseSearchInput(new URLSearchParams({ q: "静安" })),
          createSearchContext("shanghai"),
        ),
      ).rejects.toThrow("关键词楼盘分页未按顺序推进");
    },
  );

  it("区域关联命中超过 1000 个楼盘时保留最后一页房源", async () => {
    const ids = Array.from({ length: 1001 }, (_, index) => index + 1);
    payloadState.find.mockImplementation(async (params) => {
      if (params.collection === "buildings") {
        expect(params).toMatchObject({
          depth: 0,
          select: {},
          limit: 1000,
          sort: "id",
        });
        expect(params.where).toEqual({
          "city.slug": { equals: "shanghai" },
          "district.slug": { in: ["jing-an"] },
        });
        const first = params.page === 1;
        return {
          docs: (first ? ids.slice(0, 1000) : ids.slice(1000)).map((id) => ({
            id,
          })),
          hasNextPage: first,
          nextPage: first ? 2 : null,
        };
      }
      if (params.collection === "listing-reports")
        return { docs: [], hasNextPage: false };
      if (params.collection === "listings") {
        expect(params.where).toMatchObject({ building: { in: ids } });
        return {
          docs: [
            {
              ...listing(1),
              building: { ...(listing(1).building as object), id: 1001 },
            },
          ],
          hasNextPage: false,
        };
      }
      throw new Error(`unexpected collection ${String(params.collection)}`);
    });
    const rows = await createPayloadSupplyAdapter().scanEffectiveListings!(
      parseSearchInput(new URLSearchParams({ district: "jing-an" })),
      createSearchContext("shanghai", new Date("2026-07-30T00:00:00.000Z")),
    );
    expect(rows.map((row) => row.buildingId)).toEqual([1001]);
    expect(
      payloadState.find.mock.calls
        .filter(([params]) => params.collection === "buildings")
        .map(([params]) => params.page),
    ).toEqual([1, 2]);
  });

  it("关联楼盘候选超过 250000 安全上限时显式失败", async () => {
    payloadState.find.mockImplementation(async (params) => {
      if (params.collection === "listing-reports")
        return { docs: [], hasNextPage: false };
      if (params.collection === "buildings") {
        const page = Number(params.page);
        return { docs: [{ id: page }], hasNextPage: true, nextPage: page + 1 };
      }
      throw new Error(`unexpected collection ${String(params.collection)}`);
    });
    await expect(
      createPayloadSupplyAdapter().scanEffectiveListings!(
        parseSearchInput(new URLSearchParams({ q: "静安" })),
        createSearchContext("shanghai"),
      ),
    ).rejects.toThrow("关键词楼盘超过安全枚举上限");
    const pages = payloadState.find.mock.calls.filter(
      ([params]) => params.collection === "buildings",
    );
    expect(pages).toHaveLength(250);
    expect(pages.at(-1)?.[0].page).toBe(250);
  });

  it("房源标题可直接命中，不因无关联楼盘命中而漏空", async () => {
    payloadState.find.mockImplementation(async (params) => {
      if (params.collection === "buildings") {
        return { docs: [], hasNextPage: false, nextPage: null };
      }
      if (params.collection === "listing-reports") {
        return { docs: [], hasNextPage: false, nextPage: null };
      }
      if (params.collection === "listings") {
        const where = params.where as Record<string, unknown>;
        expect(where.or).toEqual([
          { availableFrom: { exists: false } },
          { availableFrom: { less_than_equal: "2026-08-01" } },
        ]);
        expect(where.and).toEqual(
          expect.arrayContaining([
            { or: [{ title: { contains: "东南角景观办公室" } }] },
          ]),
        );
        return {
          docs: [{ ...listing(1), title: "东南角景观办公室" }],
          hasNextPage: false,
          nextPage: null,
        };
      }
      throw new Error(`unexpected collection ${String(params.collection)}`);
    });

    const docs = await createPayloadSupplyAdapter().findEffectiveListings(
      parseSearchInput(
        new URLSearchParams({
          q: "东南角景观办公室",
          availableBefore: "2026-08-01",
        }),
      ),
      createSearchContext("shanghai", new Date("2026-07-30T00:00:00.000Z")),
    );
    expect(docs).toHaveLength(1);
  });

  it("uses a unique compound sort so equal timestamps stay stable across building pages", async () => {
    const fixtures = [building(1), building(2), building(3), building(4)];
    payloadState.find.mockImplementation(async (params) => {
      if (params.collection !== "buildings") {
        throw new Error(`unexpected collection ${String(params.collection)}`);
      }
      const page = typeof params.page === "number" ? params.page : 1;
      const stable =
        Array.isArray(params.sort) && params.sort.join(",") === "-updatedAt,id";
      const docs = stable
        ? fixtures.slice((page - 1) * 2, page * 2)
        : page === 1
          ? [fixtures[0], fixtures[1]]
          : [fixtures[1], fixtures[2]];
      return {
        docs,
        hasNextPage: page === 1,
        nextPage: page === 1 ? 2 : null,
      };
    });

    const adapter = createPayloadSupplyAdapter();
    const context = createSearchContext("shanghai");
    const first = await adapter.findEffectiveBuildingsPage(context, {
      page: 1,
      limit: 2,
    });
    const second = await adapter.findEffectiveBuildingsPage(context, {
      page: 2,
      limit: 2,
    });

    expect([...first.docs, ...second.docs].map(({ id }) => id)).toEqual([
      1, 2, 3, 4,
    ]);
    for (const [params] of payloadState.find.mock.calls) {
      expect(params.select).toMatchObject({
        slug: true,
        coverImage: true,
        city: true,
        status: true,
      });
      expect(params.select).not.toHaveProperty("gallery");
      expect(params.select).not.toHaveProperty("mediaItems");
      expect(params.populate).toMatchObject({
        locations: { name: true, slug: true, type: true, status: true },
      });
    }
    expect(payloadState.find.mock.calls.map(([params]) => params.sort)).toEqual(
      [
        ["-updatedAt", "id"],
        ["-updatedAt", "id"],
      ],
    );
  });

  it("枚举超过 1000 个公开楼盘后再统计、分面与分页，不静默截断", async () => {
    const fixtures = Array.from({ length: 1250 }, (_, index) =>
      makeBuilding({
        id: index + 1,
        slug: `building-${String(index + 1).padStart(4, "0")}`,
        district:
          index < 1225
            ? DISTRICT_JINGAN
            : { ...DISTRICT_JINGAN, id: 102, slug: "huang-pu", name: "黄浦区" },
      }),
    );
    payloadState.find.mockImplementation(async (params) => {
      if (params.collection !== "buildings") {
        throw new Error(`unexpected collection ${String(params.collection)}`);
      }
      const page = typeof params.page === "number" ? params.page : 1;
      const limit = typeof params.limit === "number" ? params.limit : 200;
      const start = (page - 1) * limit;
      const docs = fixtures.slice(start, start + limit);
      return {
        docs,
        hasNextPage: start + limit < fixtures.length,
        nextPage: start + limit < fixtures.length ? page + 1 : null,
      };
    });

    const context = createSearchContext("shanghai");
    const production = createPayloadSupplyAdapter();
    const all = await production.findEffectiveBuildings(context);
    const result = await searchBuildingsFiltered(
      { sort: "stock-desc", page: 50, pageSize: 24 },
      context,
      makeHomepageAdapter({
        findEffectiveBuildings: async () => all,
        aggregateEffectiveSupplyByBuildings: async () => new Map(),
      }),
    );

    expect(all).toHaveLength(1250);
    expect(result.totalDocs).toBe(1250);
    // 真实 53 页，对外封顶 50（OPT-128）；第 50 页是最后一个可翻页
    expect(result.totalPages).toBe(50);
    expect(result.capped).toBe(true);
    expect(result.docs.map((doc) => doc.slug)).toEqual([
      ...Array.from({ length: 24 }, (_, index) => `building-${1177 + index}`),
    ]);
    expect(
      new Map(result.facets.districts.map((item) => [item.slug, item.count])),
    ).toEqual(
      new Map([
        ["jingan", 1225],
        ["huang-pu", 25],
      ]),
    );
  });

  it("旧摘要扫描保持 200 条有界水合，数据库目录不复用全城水合", async () => {
    payloadState.find.mockResolvedValue({ docs: [], hasNextPage: false, nextPage: null });
    await createPayloadSupplyAdapter().findEffectiveBuildings(createSearchContext("shanghai"));
    expect(payloadState.find).toHaveBeenCalledWith(expect.objectContaining({
      collection: "buildings", limit: 200, page: 1,
    }));
  });

  it("楼盘分页游标重复时显式失败，不返回不完整目录", async () => {
    payloadState.find.mockResolvedValue({
      docs: [building(1)],
      hasNextPage: true,
      nextPage: 1,
    });
    await expect(
      createPayloadSupplyAdapter().findEffectiveBuildings(
        createSearchContext("shanghai"),
      ),
    ).rejects.toThrow("公开楼盘目录分页未连续推进");
  });

  it("旧完整摘要扫描保持顺序读取与稳定页码拼接", async () => {
    let active = 0;
    let peak = 0;
    const pending = new Map<number, () => void>();
    payloadState.find.mockImplementation(async (params) => {
      const page = Number(params.page);
      if (page > 1) {
        active++;
        peak = Math.max(peak, active);
        await new Promise<void>(resolve => pending.set(page, resolve));
        active--;
      }
      return { docs: [makeBuilding({ id: page, slug: `building-${page}` })],
        totalPages: 6, hasNextPage: page < 6, nextPage: page < 6 ? page + 1 : null };
    });
    const result = createPayloadSupplyAdapter().findEffectiveBuildings(createSearchContext("shanghai"));
    for (let page = 2; page <= 6; page++) {
      await vi.waitFor(() => expect(pending.has(page)).toBe(true));
      pending.get(page)!();
    }
    expect((await result).map(doc => doc.id)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(peak).toBe(1);
  });

  it("完整楼盘枚举发现页数变化时失败，不缓存不完整目录", async () => {
    payloadState.find.mockImplementation(async (params) => ({
      docs: [makeBuilding({ id: Number(params.page) })],
      totalPages: params.page === 1 ? 3 : 2,
      hasNextPage: params.page !== 3,
      nextPage: Number(params.page) + 1,
    }));
    await expect(createPayloadSupplyAdapter().findEffectiveBuildings(createSearchContext("shanghai")))
      .rejects.toThrow("公开楼盘目录分页未连续推进");
  });

  it("完整枚举发现跨页重复楼盘时失败", async () => {
    payloadState.find.mockImplementation(async (params) => ({
      docs: [makeBuilding({ id: 1 })], totalPages: 2,
      hasNextPage: params.page === 1, nextPage: params.page === 1 ? 2 : null,
    }));
    await expect(createPayloadSupplyAdapter().findEffectiveBuildings(createSearchContext("shanghai")))
      .rejects.toThrow("公开楼盘目录出现跨页重复");
  });

  it("首页房源轮换候选通过轻量 SQL 拉取全城有效供给，不水合完整文档", async () => {
    const adapter = createPayloadSupplyAdapter();
    expect(adapter.findHomepageListingCandidates).toBeTypeOf("function");
    payloadState.query.mockResolvedValue({
      rows: [
        { id: 101, slug: "listing-101", is_featured: true, group_key: "nanjing-west-road" },
        { id: 102, slug: "listing-102", is_featured: false, group_key: "jingan" },
      ],
    });
    const ctx = createSearchContext("shanghai", new Date("2026-10-12T00:00:00Z"), "lease");
    const candidates = await adapter.findHomepageListingCandidates!(ctx);
    expect(candidates).toEqual([
      { id: 101, slug: "listing-101", isFeatured: true, groupKey: "nanjing-west-road" },
      { id: 102, slug: "listing-102", isFeatured: false, groupKey: "jingan" },
    ]);
    expect(payloadState.find).not.toHaveBeenCalled();
    const [sql, values] = payloadState.query.mock.calls[0];
    expect(values).toEqual([
      ctx.asOf,
      null,
      "shanghai",
      "lease",
      ["traditional-office", "serviced-office", "coworking", "full-floor"],
    ]);
    expect(sql).toContain("COALESCE(ba.slug, dist.slug, b.slug");
    expect(sql).toContain("ORDER BY COALESCE(l.is_featured, false) DESC");
  });

  it("getHomepage 通过全城轻量候选洗牌后仅水合最终选中的 18 个楼盘与 18 套房源", async () => {
    const buildingCandidates = Array.from({ length: 60 }, (_, idx) => ({
      id: 200 + idx,
      groupKey: `area-${300 + Math.floor(idx / 3)}`,
    }));
    const listingCandidates = Array.from({ length: 60 }, (_, idx) => ({
      id: 500 + idx,
      slug: `listing-${500 + idx}`,
      isFeatured: idx < 6,
      groupKey: `area-${400 + Math.floor(idx / 3)}`,
    }));
    const hydratedBuildingIds: number[][] = [];
    const hydratedListingIds: number[][] = [];
    const adapter = makeHomepageAdapter({
      findHomepageBuildingOverview: async () => ({
        count: 60,
        representatives: [],
        areas: [],
        candidates: buildingCandidates,
      }),
      findHomepageListingCandidates: async () => listingCandidates,
      findFeaturedBuildings: async () => {
        throw new Error("存在轻量楼盘候选时不应调用 findFeaturedBuildings");
      },
      findFeaturedListings: async () => {
        throw new Error("存在轻量房源候选时不应调用 findFeaturedListings");
      },
      findEffectiveBuildingsByIds: async (ids) => {
        hydratedBuildingIds.push([...ids]);
        return ids.map((id) => makeBuilding({ id }));
      },
      findEffectiveListingsByIds: async (ids) => {
        hydratedListingIds.push([...ids]);
        return ids.map((id) =>
          makeListing({
            id,
            slug: `listing-${id}`,
            isFeatured: id < 506,
          }),
        );
      },
      findHomepageListingAggregate: async () => ({
        count: 60,
        types: [],
        nearbyCandidates: [],
      }),
    });

    const hp = await getHomepage(createSearchContext("shanghai"), { bucket: 901 }, adapter);
    expect(hp.featuredBuildings).toHaveLength(18);
    expect(hp.featuredListings).toHaveLength(18);
    expect(hydratedBuildingIds).toHaveLength(1);
    expect(hydratedBuildingIds[0]).toHaveLength(18);
    expect(hydratedListingIds).toHaveLength(1);
    expect(hydratedListingIds[0]).toHaveLength(18);
    // 前 6 条精选在前，后 12 条补位在后，且均包含超过原 24 上限的尾部候选
    expect(hp.featuredListings.slice(0, 6).every((l) => l.isFeatured)).toBe(true);
    expect(hp.featuredListings.slice(6).every((l) => !l.isFeatured)).toBe(true);
    expect(hp.featuredBuildings.some((b) => b.id >= 224)).toBe(true);
    expect(hp.featuredListings.some((l) => l.id >= 524)).toBe(true);
  });

  it("findBuildingPageSelection 使用极简 slug 次序查询并对并发冷筛选做同城合并", async () => {
    const adapter = createPayloadSupplyAdapter();
    let resolveSlugQuery!: (value: { rows: Array<{ id: number; slug: string }> }) => void;
    let slugQueryCalls = 0;
    const pageCalls: Array<{ text: string; values: unknown[] }> = [];

    payloadState.query.mockImplementation((text: string, values: unknown[]) => {
      if (text.includes("SELECT b.id, b.slug") && !text.includes("jsonb_build_object")) {
        slugQueryCalls++;
        return new Promise((resolve) => {
          resolveSlugQuery = resolve;
        });
      }
      pageCalls.push({ text, values });
      return Promise.resolve({
        rows: [
          {
            result: {
              supply: [{ id: 2, count: 1, area: 120 }],
              totalDocs: 1,
              withStockTotal: 1,
              withoutStockTotal: 0,
              unfilteredTotalDocs: 2,
              facets: { districts: [], businessAreas: [], grades: [], metroLines: [], metros: [] },
              dimensionHits: {},
            },
          },
        ],
      });
    });

    const ctx = createSearchContext("shanghai");
    const first = adapter.findBuildingPageSelection!(
      { district: ["jingan"], sort: "stock-desc", page: 1, pageSize: 24 },
      ctx,
    );
    const second = adapter.findBuildingPageSelection!(
      { grade: ["grade-a"], sort: "area-desc", page: 2, pageSize: 24 },
      ctx,
    );

    // 两个并发的不同筛选条件共享同一次全城 slug 次序查询
    await new Promise((r) => setTimeout(r, 10));
    expect(slugQueryCalls).toBe(1);
    resolveSlugQuery({
      rows: [
        { id: 1, slug: "b-tower" },
        { id: 2, slug: "a-tower" },
      ],
    });

    const [res1, res2] = await Promise.all([first, second]);
    expect(res1.totalDocs).toBe(1);
    expect(res2.totalDocs).toBe(1);
    expect(slugQueryCalls).toBe(1);
    expect(pageCalls).toHaveLength(2);
    // 传给 buildBuildingPageQuery 的 $5 为按 slug.localeCompare 排序后的 [2, 1]
    expect(pageCalls[0].values[4]).toEqual([2, 1]);
    expect(pageCalls[1].values[4]).toEqual([2, 1]);
  });

  it("findHomepageBuildingOverview 并发调用按城市合并为单次全城元数据查询", async () => {
    const adapter = createPayloadSupplyAdapter();
    let resolveMeta!: (value: { rows: Record<string, unknown>[] }) => void;
    let metaCalls = 0;

    payloadState.query.mockImplementation(() => {
      metaCalls++;
      return new Promise((resolve) => {
        resolveMeta = resolve;
      });
    });

    const ctx = createSearchContext("shanghai");
    const p1 = adapter.findHomepageBuildingOverview!(ctx, []);
    const p2 = adapter.findHomepageBuildingOverview!(ctx, []);
    await new Promise((r) => setTimeout(r, 10));
    expect(metaCalls).toBe(1);

    resolveMeta({
      rows: [{ id: 1, slug: "one", name: "一号楼", city: CITY_SHANGHAI, area_slug: null, cover_id: null }],
    });
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.count).toBe(1);
    expect(r2.count).toBe(1);
    expect(metaCalls).toBe(1);
  });

  it("findHomepageSaleBuildingCandidates 与 findHomepageSaleListingCandidates 使用统一有效供给 SQL 并固定 sale 口径", async () => {
    const adapter = createPayloadSupplyAdapter();
    const calls: Array<{ text: string; values: unknown[] }> = [];
    payloadState.query.mockImplementation((text: string, values: unknown[]) => {
      calls.push({ text, values });
      if (text.includes("sale_area")) {
        return Promise.resolve({
          rows: [
            { id: 301, slug: "sale-tower-1", group_key: "lujiazui", listing_count: 3, sale_area: 1850.5 },
          ],
        });
      }
      return Promise.resolve({
        rows: [
          { id: 901, slug: "sale-listing-1", is_featured: true, group_key: "lujiazui" },
        ],
      });
    });

    const leaseCtx = createSearchContext("shanghai", undefined, "lease");
    const saleBuildings = await adapter.findHomepageSaleBuildingCandidates!(leaseCtx);
    const saleListings = await adapter.findHomepageSaleListingCandidates!(leaseCtx);

    expect(saleBuildings).toEqual([
      { id: 301, slug: "sale-tower-1", groupKey: "lujiazui", listingCount: 3, saleArea: 1850.5 },
    ]);
    expect(saleListings).toEqual([
      { id: 901, slug: "sale-listing-1", isFeatured: true, groupKey: "lujiazui" },
    ]);
    expect(calls).toHaveLength(2);
    // 即使传入 leaseCtx，两个方法内部都强制以 businessType = 'sale' 查统一有效供给
    expect(calls[0].values[3]).toBe("sale");
    expect(calls[1].values[3]).toBe("sale");
    expect(calls[0].text).toContain("listing_reports");
    expect(calls[1].text).toContain("listing_reports");
  });

  it("getHomepage 轮换并水合在售楼盘与在售房源，附带在售面积与套数且水合上下文为 sale", async () => {
    const saleBuildingCandidates = Array.from({ length: 24 }, (_, index) => ({
      id: 700 + index,
      slug: `sale-b-${index}`,
      groupKey: `area-${Math.floor(index / 3)}`,
      listingCount: 2 + (index % 3),
      saleArea: 500 + index * 100,
    }));
    const saleListingCandidates = Array.from({ length: 24 }, (_, index) => ({
      id: 800 + index,
      slug: `sale-l-${index}`,
      isFeatured: index < 3,
      groupKey: `area-${Math.floor(index / 3)}`,
    }));

    const saleHydrateContexts: Array<string | undefined> = [];
    const adapter = makeHomepageAdapter({
      findHomepageBuildingOverview: async () => ({ count: 0, representatives: [], areas: [], candidates: [] }),
      findHomepageListingCandidates: async () => [],
      findHomepageListingAggregate: async () => ({ count: 0, types: [], nearbyCandidates: [] }),
      findHomepageSaleBuildingCandidates: async () => saleBuildingCandidates,
      findHomepageSaleListingCandidates: async () => saleListingCandidates,
      findEffectiveBuildingsByIds: async (ids) => ids.map((id) => makeBuilding({ id, slug: `sale-b-${id - 700}` })),
      findEffectiveListingsByIds: async (ids, ctx) => {
        saleHydrateContexts.push(ctx.businessType);
        return ids.map((id) => makeListing({ id, slug: `sale-l-${id - 800}`, businessType: "sale", isFeatured: id < 803 }));
      },
    });

    const hpA = await getHomepage(createSearchContext("shanghai", undefined, "lease"), { bucket: 1001 }, adapter);
    const hpB = await getHomepage(createSearchContext("shanghai", undefined, "lease"), { bucket: 1002 }, adapter);

    expect(hpA.saleBuildings).toHaveLength(18);
    expect(hpA.saleListings).toHaveLength(18);
    expect(hpA.saleBuildings?.[0]?.listingCount).toBeGreaterThanOrEqual(2);
    expect(hpA.saleBuildings?.[0]?.leasableArea).toBeGreaterThanOrEqual(500);
    expect(hpA.saleBuildings?.slice(0, 2).map((b) => b.id)).toEqual([700, 701]);
    expect(hpA.saleBuildings?.map((b) => b.id)).not.toEqual(hpB.saleBuildings?.map((b) => b.id));
    expect(hpA.saleListings?.map((l) => l.id)).not.toEqual(hpB.saleListings?.map((l) => l.id));
    expect(saleHydrateContexts).toEqual(["sale", "sale"]);
  });
});
