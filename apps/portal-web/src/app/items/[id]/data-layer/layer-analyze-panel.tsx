// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

/**
 * In-browser SQL analysis over one sublayer (#175, unit 1).
 *
 * The layer arrives as GeoParquet from the export endpoint (so the
 * download permission gates analysis with zero new policy surface),
 * gets registered with the shared DuckDB-WASM instance, and every
 * query after that runs on the visitor's own machine. Free at any
 * scale, offline once loaded, and invisible to the server.
 *
 * Attribute queries plus save-as-layer (units 1 and 3): the
 * geometry column is present as WKB binary but there are no spatial
 * functions yet; the spatial extension (self-hosted, air-gap rules)
 * is the remaining unit.
 *
 * Two modes since #176: a guided Builder (field picker, typed
 * filters, grouping, verified-safe spatial options) that generates
 * readable SQL live, and the raw SQL editor. The generated SQL is
 * always visible and one click from editable, so the builder
 * teaches the language instead of hiding it.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { AlertTriangle, Loader2, Play, Save, Sparkles } from 'lucide-react';
import { AnalyzeQueryBuilder } from './analyze-query-builder';
import { AnalyzePastRuns } from './analyze-past-runs';
import { AnalyzeBufferGuide } from './analyze-buffer-guide';
import { AnalyzeCalculateGeometryGuide } from './analyze-calculate-geometry-guide';
import { AnalyzeClipGuide } from './analyze-clip-guide';
import { AnalyzeContourGuide } from './analyze-contour-guide';
import { AnalyzeDensifyGuide } from './analyze-densify-guide';
import { AnalyzeEraseGuide } from './analyze-erase-guide';
import { AnalyzeFishnetGuide } from './analyze-fishnet-guide';
import { AnalyzeGroupByGuide } from './analyze-group-by-guide';
import { AnalyzeManifestGuide } from './analyze-manifest-guide';
import { AnalyzeNearestNeighborGuide } from './analyze-nearest-neighbor-guide';
import { AnalyzeTravelTimeGuide } from './analyze-travel-time-guide';
import { AnalyzeSimplifyGuide } from './analyze-simplify-guide';
import { AnalyzeRandomSampleGuide } from './analyze-random-sample-guide';
import { AnalyzeTopNGuide } from './analyze-top-n-guide';
import type {
  DataLayerSublayer,
  FeatureField,
} from '@gratis-gis/shared-types';
import type { AsyncDuckDBConnection } from '@duckdb/duckdb-wasm';
import { toast } from '@/lib/toast';
import { useFormat } from '@/lib/i18n/format';
import { useT } from '@/lib/i18n/locale-context';
import {
  getDuckDb,
  isSpatialAvailable,
  registerParquetView,
  releaseParquetFile,
  runQuery,
  RESULT_ROW_CAP,
  type QueryResultTable,
} from '@/lib/duckdb-wasm';
import {
  quoteSqlIdent,
  sanitizeFieldName,
  uniqueFieldNames,
} from '@/lib/analyze-save-columns';
import {
  importStreamErrorText,
  readImportStreamResult,
} from '@/lib/import-stream-result';
import {
  analyzeToolDeepLink,
  type AnalyzeToolId,
} from '@/lib/analyze-tool-ids';

interface Props {
  itemId: string;
  layer: DataLayerSublayer;
  /** Expand this Analyze guide on mount (`?tool=` deep link). */
  initialTool?: AnalyzeToolId | null;
}

type Phase =
  | { kind: 'booting'; step: string }
  | { kind: 'ready' }
  | { kind: 'boot-error'; message: string };

export function LayerAnalyzePanel({ itemId, layer, initialTool = null }: Props) {
  const fmt = useFormat();
  const t = useT();
  // Past runs "Edit & re-run" remounts the guide chips (defaultOpen
  // is mount-only). Deep-link ?tool= still seeds the first open.
  const [openTool, setOpenTool] = useState<AnalyzeToolId | null>(initialTool);
  const [guideEpoch, setGuideEpoch] = useState(0);
  // View name mirrors the layer's table name so queries read like
  // the schema the author already knows (SELECT * FROM facilities).
  const viewName = (layer.name || 'layer').replace(/[^a-zA-Z0-9_]/g, '_');

  const [phase, setPhase] = useState<Phase>({
    kind: 'booting',
    step: '',
  });
  const [sql, setSql] = useState(`SELECT * FROM "${viewName}" LIMIT 100`);
  // Builder is the front door (casual users first); SQL mode is one
  // click away and is where the starters land. Switching back to the
  // builder regenerates the SQL from the builder's state, discarding
  // hand edits, which the toggle's title spells out.
  const [mode, setMode] = useState<'builder' | 'sql'>('builder');
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<
    (QueryResultTable & { truncated: boolean }) | null
  >(null);
  const [queryError, setQueryError] = useState<string | null>(null);
  const connRef = useRef<AsyncDuckDBConnection | null>(null);
  const router = useRouter();
  const [saveOpen, setSaveOpen] = useState(false);
  const [saveTitle, setSaveTitle] = useState('');
  const [saveBusy, setSaveBusy] = useState(false);

  useEffect(() => {
    if (initialTool) {
      setOpenTool(initialTool);
      setGuideEpoch((n) => n + 1);
    }
  }, [initialTool]);

  function focusAnalyzeTool(tool: AnalyzeToolId): void {
    setOpenTool(tool);
    setGuideEpoch((n) => n + 1);
    router.replace(analyzeToolDeepLink(itemId, tool, layer.id));
  }

  /**
   * Unit 3 of #175: persist the CURRENT query's result as a brand
   * new data_layer item. The result is COPY'd to Parquet inside the
   * WASM engine (so types survive exactly as DuckDB computed them),
   * a layer schema is derived from DESCRIBE on that file, the item
   * is created through the same POST the new-item wizard uses, and
   * the bytes upload through the existing per-layer import, whose
   * server side already reads Parquet. A result with a WKB
   * geometry column becomes a spatial layer inheriting this source
   * layer's geometry type (an attribute query does not change the
   * family); without one it becomes an attribute-only table.
   */
  async function saveAsLayer(): Promise<void> {
    const conn = connRef.current;
    const title = saveTitle.trim();
    if (!conn || title.length === 0 || saveBusy) return;
    setSaveBusy(true);
    const outFile = `analysis-out-${Date.now()}.parquet`;
    try {
      // Trailing semicolons would terminate the COPY's inner SELECT.
      const inner = sql.trim().replace(/;+\s*$/, '');
      const described = await runQuery(
        conn,
        `DESCRIBE SELECT * FROM (${inner}) AS q`,
      );
      const attrCols: Array<{ name: string; type: string }> = [];
      let geometryCol: string | null = null;
      for (const row of described.rows) {
        const colName = String(row[0] ?? '');
        const colType = String(row[1] ?? '');
        if (geometryCol === null && isGeometryColumn(colName, colType)) {
          geometryCol = colName;
          continue;
        }
        // A second geometry column has no place in the one-geometry
        // layer model; leave it out rather than store a blob.
        if (isGeometryColumn(colName, colType)) continue;
        attrCols.push({ name: colName, type: colType });
      }
      const hasGeometry = geometryCol !== null;
      // The import keeps only properties whose key is a schema field
      // name, so the file is written with the sanitized names the
      // schema declares. Without this, `count(*)` or "Total" became
      // an empty column.
      const fieldNames = uniqueFieldNames(
        attrCols.map((c) => c.name),
        geometryCol !== null ? [geometryCol] : [],
      );
      const fields: FeatureField[] = attrCols.map((c, i) => ({
        name: fieldNames[i]!,
        label: c.name,
        type: duckdbTypeToFieldType(c.type),
        nullable: true,
      }));
      const selectList = [
        ...attrCols.map(
          (c, i) => `${quoteSqlIdent(c.name)} AS ${quoteSqlIdent(fieldNames[i]!)}`,
        ),
        ...(geometryCol !== null ? [quoteSqlIdent(geometryCol)] : []),
      ];
      if (selectList.length === 0) {
        throw new Error('The result has no columns to save.');
      }
      await conn.query(
        `COPY (SELECT ${selectList.join(', ')} FROM (${inner}) AS q) TO '${outFile}' (FORMAT PARQUET)`,
      );
      const db = await getDuckDb();
      const bytes = await db.copyFileToBuffer(outFile);

      const createRes = await fetch('/api/portal/items', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          type: 'data_layer',
          title,
          description: `Created from an in-browser SQL analysis of "${layer.label || layer.name}".`,
          tags: [],
          access: 'private',
          data: {
            version: 3,
            storageType: 'postgis',
            layers: [
              {
                id: 'layer-1',
                label: title,
                name: sanitizeFieldName(title).slice(0, 40) || 'analysis',
                geometryType: hasGeometry ? layer.geometryType : null,
                fields,
                editingEnabled: true,
              },
            ],
          },
        }),
      });
      if (!createRes.ok) {
        throw new Error(
          `Could not create the layer (${createRes.status}): ${await createRes
            .text()
            .catch(() => '')}`,
        );
      }
      const created = (await createRes.json()) as { id: string };

      const form = new FormData();
      form.append(
        'file',
        new File([bytes as BlobPart], 'analysis.parquet'),
      );
      const importRes = await fetch(
        `/api/portal/items/${created.id}/layers/layer-1/import?mode=replace`,
        { method: 'POST', body: form },
      );
      // The import answers NDJSON and reports a failure after the
      // first line only as an `error` event under status 200, so the
      // status alone cannot say the rows loaded.
      const importText = await importRes.text().catch(() => '');
      let importError: string | null = null;
      if (!importRes.ok) {
        importError = importStreamErrorText(importRes.status, importText);
      } else {
        try {
          readImportStreamResult(importText);
        } catch (err) {
          importError = err instanceof Error ? err.message : String(err);
        }
      }
      if (importError !== null) {
        // The empty item exists at this point; say so instead of
        // silently deleting work the user may want to retry into.
        throw new Error(
          `The layer was created but loading the rows failed: ${importError} Open the new item to retry the import.`,
        );
      }
      toast.success(`Layer "${title}" created`);
      router.push(`/items/${created.id}`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      // Scratch file cleanup is best-effort; the WASM FS dies with
      // the tab anyway.
      void getDuckDb()
        .then((db) => db.dropFile(outFile))
        .catch(() => undefined);
      setSaveBusy(false);
    }
  }

  const execute = useCallback(async (statement: string) => {
    const conn = connRef.current;
    if (!conn) return;
    setRunning(true);
    setQueryError(null);
    try {
      setResult(await runQuery(conn, statement));
    } catch (err) {
      setResult(null);
      setQueryError(err instanceof Error ? err.message : String(err));
    } finally {
      setRunning(false);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    let conn: AsyncDuckDBConnection | null = null;
    // A name per open, so a reopened panel downloads the current rows
    // and this open's copy can be dropped when it closes.
    const fileName = `layer-${itemId}-${layer.id}-${Date.now()}.parquet`;
    (async () => {
      try {
        setPhase({
          kind: 'booting',
          step: t('analyzeWorkbench.bootStartingEngine'),
        });
        conn = await registerParquetView({
          fileName,
          viewName,
          bytes: async () => {
            if (!cancelled) {
              setPhase({
                kind: 'booting',
                step: t('analyzeWorkbench.bootDownloading'),
              });
            }
            const res = await fetch(
              `/api/portal/items/${itemId}/layers/${layer.id}/geoparquet`,
            );
            if (!res.ok) {
              throw new Error(
                res.status === 403
                  ? t('analyzeWorkbench.bootNeedDownload')
                  : `Layer download failed (${res.status})`,
              );
            }
            return new Uint8Array(await res.arrayBuffer());
          },
        });
        if (cancelled) {
          // The cleanup already ran while this was downloading, with
          // no connection to close. Close the one opened since.
          void conn.close().catch(() => undefined);
          void releaseParquetFile(fileName);
          return;
        }
        connRef.current = conn;
        setPhase({ kind: 'ready' });
        // Kick off the preview so the panel opens showing data, not
        // an empty grid waiting for input.
        await execute(`SELECT * FROM "${viewName}" LIMIT 100`);
      } catch (err) {
        if (!cancelled) {
          setPhase({
            kind: 'boot-error',
            message: err instanceof Error ? err.message : String(err),
          });
        }
      }
    })();
    return () => {
      cancelled = true;
      connRef.current = null;
      // Close asynchronously; nothing depends on the teardown.
      void conn?.close().catch(() => undefined);
      if (conn) void releaseParquetFile(fileName);
    };
    // execute is stable (useCallback with no deps).
  }, [itemId, layer.id, viewName, execute, t]);

  const countField = firstTextField(layer);
  const spatial = isSpatialAvailable();
  const starters: Array<{ label: string; sql: string }> = [
    {
      label: t('analyzeWorkbench.starterPreview'),
      sql: `SELECT * FROM "${viewName}" LIMIT 100`,
    },
    // SUMMARIZE is DuckDB's built-in per-column profile: min / max /
    // distinct counts / null fraction in one click, the fastest
    // possible "what is in this layer" answer.
    {
      label: t('analyzeWorkbench.starterColumnProfile'),
      sql: `SUMMARIZE "${viewName}"`,
    },
    ...(countField !== null
      ? [
          {
            label: t('analyzeWorkbench.starterCountBy', { field: countField }),
            sql: `SELECT "${countField}", count(*) AS features\nFROM "${viewName}"\nGROUP BY 1\nORDER BY features DESC`,
          },
        ]
      : []),
    // Spatial starter (needs the spatial extension). Geometry type +
    // extent per family is safe on any layer regardless of CRS and
    // shows off that ST_* now works; the column is named "geometry"
    // on every portal-exported GeoParquet. The ::VARCHAR cast on
    // ST_GeometryType matters: it returns a custom enum that errors
    // when materialized raw (same cast the server reader uses).
    ...(spatial
      ? [
          {
            label: t('analyzeWorkbench.starterGeometrySummary'),
            sql: `SELECT ST_GeometryType(geometry)::VARCHAR AS geometry_type,\n       count(*) AS features,\n       round(ST_XMin(ST_Extent_Agg(geometry)), 5) AS min_x,\n       round(ST_YMin(ST_Extent_Agg(geometry)), 5) AS min_y,\n       round(ST_XMax(ST_Extent_Agg(geometry)), 5) AS max_x,\n       round(ST_YMax(ST_Extent_Agg(geometry)), 5) AS max_y\nFROM "${viewName}"\nGROUP BY 1`,
          },
        ]
      : []),
  ];

  if (phase.kind === 'boot-error') {
    return (
      <div className="flex items-start gap-1.5 border-t border-border bg-danger/5 px-3 py-2 text-2xs text-danger">
        <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" />
        <span>{phase.message}</span>
      </div>
    );
  }

  if (phase.kind === 'booting') {
    return (
      <div className="flex items-center gap-2 border-t border-border px-3 py-2 text-2xs text-muted">
        <Loader2 className="h-3 w-3 animate-spin" />
        {phase.step}…
      </div>
    );
  }

  return (
    <div className="border-t border-border">
      <div className="space-y-2 p-3">
        <div className="flex flex-wrap items-center gap-1.5">
          {/* Mode toggle: Builder generates the SQL; SQL edits it
              raw. Going back to Builder regenerates from the
              builder's state, so hand edits are overwritten (the
              title says so up front). */}
          <div className="flex items-center rounded-md border border-border bg-surface-1 p-0.5">
            <button
              type="button"
              onClick={() => setMode('builder')}
              aria-pressed={mode === 'builder'}
              title={t('analyzeWorkbench.modeBuilderTitle')}
              className={`rounded px-2 py-0.5 text-2xs font-medium transition-colors ${
                mode === 'builder'
                  ? 'bg-accent text-accent-foreground'
                  : 'text-ink-1 hover:bg-surface-2'
              }`}
            >
              {t('analyzeWorkbench.modeBuilder')}
            </button>
            <button
              type="button"
              onClick={() => setMode('sql')}
              aria-pressed={mode === 'sql'}
              title={t('analyzeWorkbench.modeSqlTitle')}
              className={`rounded px-2 py-0.5 text-2xs font-medium transition-colors ${
                mode === 'sql'
                  ? 'bg-accent text-accent-foreground'
                  : 'text-ink-1 hover:bg-surface-2'
              }`}
            >
              {t('analyzeWorkbench.modeSql')}
            </button>
          </div>
          <Sparkles className="h-3.5 w-3.5 text-muted" aria-hidden />
          {starters.map((s) => (
            <button
              key={s.label}
              type="button"
              onClick={() => {
                // Starters are raw SQL, so they land in SQL mode;
                // otherwise the builder would instantly regenerate
                // over them.
                setMode('sql');
                setSql(s.sql);
                void execute(s.sql);
              }}
              className="rounded-full border border-border bg-surface-1 px-2 py-0.5 text-2xs text-ink-1 hover:bg-surface-2"
            >
              {s.label}
            </button>
          ))}
          <span className="ml-auto text-2xs text-muted">
            {t('analyzeWorkbench.browserOnlyHint')}
          </span>
        </div>
        {/* Meter buffers need PROJ; DuckDB-WASM does not ship it
            honestly. Offer a server derived_layer recipe instead of
            a lying in-browser ST_Buffer (R4-analyze-buffer-derived). */}
        {layer.geometryType ? (
          <div
            key={guideEpoch}
            className="flex flex-wrap items-start gap-2"
          >
            <AnalyzeBufferGuide
              itemId={itemId}
              layerKey={layer.id}
              sourceLabel={layer.label || layer.name || 'Layer'}
              defaultOpen={openTool === 'buffer'}
            />
            <AnalyzeClipGuide
              itemId={itemId}
              layerKey={layer.id}
              sourceLabel={layer.label || layer.name || 'Layer'}
              defaultOpen={openTool === 'clip'}
            />
            <AnalyzeEraseGuide
              itemId={itemId}
              layerKey={layer.id}
              sourceLabel={layer.label || layer.name || 'Layer'}
              defaultOpen={openTool === 'erase'}
            />
            <AnalyzeManifestGuide
              tool="centroid"
              itemId={itemId}
              layerKey={layer.id}
              sourceLabel={layer.label || layer.name || 'Layer'}
              defaultOpen={openTool === 'centroid'}
            />
            <AnalyzeManifestGuide
              tool="convex-hull"
              itemId={itemId}
              layerKey={layer.id}
              sourceLabel={layer.label || layer.name || 'Layer'}
              defaultOpen={openTool === 'convex-hull'}
            />
            <AnalyzeManifestGuide
              tool="bbox"
              itemId={itemId}
              layerKey={layer.id}
              sourceLabel={layer.label || layer.name || 'Layer'}
              defaultOpen={openTool === 'bbox'}
            />
            <AnalyzeManifestGuide
              tool="dissolve"
              itemId={itemId}
              layerKey={layer.id}
              sourceLabel={layer.label || layer.name || 'Layer'}
              defaultOpen={openTool === 'dissolve'}
            />
            <AnalyzeSimplifyGuide
              itemId={itemId}
              layerKey={layer.id}
              sourceLabel={layer.label || layer.name || 'Layer'}
              defaultOpen={openTool === 'simplify'}
            />
            <AnalyzeDensifyGuide
              itemId={itemId}
              layerKey={layer.id}
              sourceLabel={layer.label || layer.name || 'Layer'}
              defaultOpen={openTool === 'densify'}
            />
            <AnalyzeManifestGuide
              tool="vertices"
              itemId={itemId}
              layerKey={layer.id}
              sourceLabel={layer.label || layer.name || 'Layer'}
              defaultOpen={openTool === 'vertices'}
            />
            <AnalyzeCalculateGeometryGuide
              itemId={itemId}
              layerKey={layer.id}
              sourceLabel={layer.label || layer.name || 'Layer'}
              defaultOpen={openTool === 'calculate-geometry'}
            />
            <AnalyzeNearestNeighborGuide
              itemId={itemId}
              layerKey={layer.id}
              sourceLabel={layer.label || layer.name || 'Layer'}
              defaultOpen={openTool === 'nearest-neighbor'}
            />
            <AnalyzeTravelTimeGuide
              itemId={itemId}
              layerKey={layer.id}
              sourceLabel={layer.label || layer.name || 'Layer'}
              geometryType={layer.geometryType}
              fields={layer.fields ?? []}
            />
            {layer.geometryType === 'polygon' ? (
              <AnalyzeFishnetGuide
                itemId={itemId}
                layerKey={layer.id}
                sourceLabel={layer.label || layer.name || 'Layer'}
                defaultOpen={openTool === 'fishnet'}
              />
            ) : null}
            {layer.geometryType === 'point' ? (
              <AnalyzeContourGuide
                itemId={itemId}
                layerKey={layer.id}
                sourceLabel={layer.label || layer.name || 'Layer'}
                fields={layer.fields ?? []}
                defaultOpen={openTool === 'contour'}
              />
            ) : null}
            <AnalyzeGroupByGuide
              itemId={itemId}
              layerKey={layer.id}
              sourceLabel={layer.label || layer.name || 'Layer'}
              fields={layer.fields ?? []}
              defaultOpen={openTool === 'group-by'}
            />
            <AnalyzeTopNGuide
              itemId={itemId}
              layerKey={layer.id}
              sourceLabel={layer.label || layer.name || 'Layer'}
              fields={layer.fields ?? []}
              defaultOpen={openTool === 'top-n'}
            />
            <AnalyzeRandomSampleGuide
              itemId={itemId}
              layerKey={layer.id}
              sourceLabel={layer.label || layer.name || 'Layer'}
              defaultOpen={openTool === 'random-sample'}
            />
          </div>
        ) : null}
        <AnalyzePastRuns
          itemId={itemId}
          layerKey={layer.id}
          onEditTool={focusAnalyzeTool}
        />
        {mode === 'builder' ? (
          <AnalyzeQueryBuilder
            viewName={viewName}
            fields={layer.fields ?? []}
            geometryType={layer.geometryType}
            spatialAvailable={spatial}
            onSql={setSql}
          />
        ) : null}
        <textarea
          value={sql}
          onChange={(e) => setSql(e.target.value)}
          onKeyDown={(e) => {
            if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
              e.preventDefault();
              void execute(sql);
            }
          }}
          rows={mode === 'builder' ? 3 : 4}
          spellCheck={false}
          readOnly={mode === 'builder'}
          onFocus={() => {
            // Clicking into the preview while building is the natural
            // "let me tweak this" gesture; flip to SQL mode so the
            // builder stops regenerating underneath the caret.
            if (mode === 'builder') setMode('sql');
          }}
          className={`w-full resize-y rounded-md border border-border p-2 font-mono text-xs text-ink-0 focus:border-accent focus:outline-hidden focus:ring-1 focus:ring-accent/30 ${
            mode === 'builder' ? 'bg-surface-2/60' : 'bg-surface-1'
          }`}
          aria-label={t('analyzeWorkbench.sqlAriaLabel')}
        />
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => void execute(sql)}
            disabled={running}
            className="inline-flex h-7 items-center gap-1.5 rounded-md bg-ink-1 px-2.5 text-xs font-medium text-surface-0 hover:opacity-90 disabled:opacity-50"
          >
            {running ? (
              <Loader2 className="h-3 w-3 animate-spin" />
            ) : (
              <Play className="h-3 w-3" />
            )}
            {t('analyzeWorkbench.run')}
          </button>
          {result ? (
            <button
              type="button"
              onClick={() => {
                setSaveTitle(
                  t('analyzeWorkbench.defaultSaveTitle', {
                    label: layer.label || layer.name || 'Layer',
                  }),
                );
                setSaveOpen((v) => !v);
              }}
              disabled={running || saveBusy}
              className="inline-flex h-7 items-center gap-1.5 rounded-md border border-border bg-surface-1 px-2.5 text-xs font-medium text-ink-1 hover:bg-surface-2 disabled:opacity-50"
              title={t('analyzeWorkbench.saveAsLayerTitle')}
            >
              <Save className="h-3 w-3" />
              {t('analyzeWorkbench.saveAsLayer')}
            </button>
          ) : null}
          {result ? (
            <span className="text-2xs text-muted">
              {t('analyzeWorkbench.rowsInMs', {
                rows: result.rowCount,
                ms: result.elapsedMs,
              })}
              {result.truncated
                ? t('analyzeWorkbench.showingFirst', {
                    cap: fmt.number(RESULT_ROW_CAP),
                  })
                : ''}
            </span>
          ) : null}
        </div>
        {saveOpen ? (
          <div className="flex flex-wrap items-center gap-2 rounded-md border border-border bg-surface-1 p-2">
            <label className="text-2xs font-medium text-ink-1" htmlFor="analyze-save-title">
              {t('analyzeWorkbench.newLayerTitle')}
            </label>
            <input
              id="analyze-save-title"
              type="text"
              value={saveTitle}
              onChange={(e) => setSaveTitle(e.target.value)}
              className="h-7 min-w-56 flex-1 rounded border border-border bg-surface-0 px-2 text-xs focus:border-accent focus:outline-hidden focus:ring-1 focus:ring-accent/30"
            />
            <button
              type="button"
              onClick={() => void saveAsLayer()}
              disabled={saveBusy || saveTitle.trim().length === 0}
              className="inline-flex h-7 items-center gap-1.5 rounded-md bg-ink-1 px-2.5 text-xs font-medium text-surface-0 hover:opacity-90 disabled:opacity-50"
            >
              {saveBusy ? <Loader2 className="h-3 w-3 animate-spin" /> : null}
              {saveBusy
                ? t('analyzeWorkbench.creating')
                : t('analyzeWorkbench.createLayer')}
            </button>
            <button
              type="button"
              onClick={() => setSaveOpen(false)}
              disabled={saveBusy}
              className="h-7 rounded-md border border-border bg-surface-1 px-2.5 text-xs text-ink-1 hover:bg-surface-2 disabled:opacity-50"
            >
              {t('analyzeWorkbench.cancel')}
            </button>
            <p className="w-full text-2xs text-muted">
              {t('analyzeWorkbench.saveAsLayerHint')}
            </p>
          </div>
        ) : null}
        {queryError ? (
          <div className="flex items-start gap-1.5 rounded-md bg-danger/5 px-2 py-1.5 text-2xs text-danger">
            <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" />
            <span className="font-mono">{queryError}</span>
          </div>
        ) : null}
        {result && result.columns.length > 0 ? (
          <div className="max-h-80 overflow-auto rounded-md border border-border">
            <table className="w-full border-collapse text-left font-mono text-2xs">
              <thead className="sticky top-0 bg-surface-2">
                <tr>
                  {result.columns.map((c) => (
                    <th
                      key={c}
                      className="whitespace-nowrap border-b border-border px-2 py-1 font-semibold text-ink-0"
                    >
                      {c}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {result.rows.map((row, i) => (
                  <tr key={i} className="odd:bg-surface-1">
                    {row.map((cell, j) => (
                      <td
                        key={j}
                        className="max-w-64 truncate whitespace-nowrap border-b border-border/50 px-2 py-1 text-ink-1"
                        title={cell === null ? undefined : String(cell)}
                      >
                        {cell === null ? (
                          <span className="text-muted">null</span>
                        ) : (
                          String(cell)
                        )}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : null}
        <p className="text-2xs text-muted">
          {t('analyzeWorkbench.sqlFooterLayerAvailable')}{' '}
          <span className="font-mono">&quot;{viewName}&quot;</span>.{' '}
          {spatial ? (
            <>
              {t('analyzeWorkbench.sqlFooterSpatialLead')}{' '}
              <span className="font-mono">geometry</span>{' '}
              {t('analyzeWorkbench.sqlFooterSpatialMid')}{' '}
              <strong>{t('analyzeWorkbench.bufferAction')}</strong>{' '}
              {t('analyzeWorkbench.sqlFooterSpatialTail')}
            </>
          ) : (
            t('analyzeWorkbench.sqlFooterSpatialUnavailable')
          )}
        </p>
      </div>
    </div>
  );
}

/** First string-typed field name, for the count-by starter. */
function firstTextField(layer: DataLayerSublayer): string | null {
  const f = (layer.fields ?? []).find((fl) => fl.type === 'string');
  return f?.name ?? null;
}

/**
 * Geometry-column detection for the save flow, covering both worlds:
 * with the spatial extension loaded, GeoParquet reads (and spatial
 * SQL results) type the column GEOMETRY, any name; without it, the
 * column is a WKB BLOB under a conventional name, mirroring the
 * server importer's fallback. Either way the COPY that follows
 * round-trips through the same server import path a hand-uploaded
 * file would (a GEOMETRY column even gains real geo metadata on
 * write, since spatial is loaded when it is present).
 */
function isGeometryColumn(name: string, type: string): boolean {
  if (baseType(type) === 'GEOMETRY') return true;
  return (
    baseType(type) === 'BLOB' &&
    ['geometry', 'geom', 'wkb_geometry'].includes(name.toLowerCase())
  );
}

/** "DECIMAL(10,2)" to "DECIMAL". */
function baseType(t: string): string {
  return t.trim().toUpperCase().replace(/\(.*$/, '').trim();
}

const NUMERIC_BASE_TYPES = new Set([
  'TINYINT',
  'SMALLINT',
  'INTEGER',
  'BIGINT',
  'HUGEINT',
  'UTINYINT',
  'USMALLINT',
  'UINTEGER',
  'UBIGINT',
  'UHUGEINT',
  'FLOAT',
  'DOUBLE',
  'REAL',
  'DECIMAL',
  'NUMERIC',
  'VARINT',
  'BIGNUM',
]);

/** DuckDB column type to portal field type; token-based like the
 *  server-side mapping so INTERVAL does not misfile as number. */
function duckdbTypeToFieldType(t: string): FeatureField['type'] {
  const base = baseType(t);
  if (NUMERIC_BASE_TYPES.has(base)) return 'number';
  if (base === 'BOOLEAN' || base === 'BOOL') return 'boolean';
  if (base === 'DATE' || base.startsWith('TIMESTAMP') || base.startsWith('TIME')) {
    return 'date';
  }
  return 'string';
}
