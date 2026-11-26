import * as vscode from 'vscode';
import { PartMapping, SyncEngine } from './sync';
import { parsePartUri, SCHEME } from './uris';

/**
 * Plain HTML and CSS support reaches the virtual tabs by itself, because the editor's built-in
 * services key off the language of a document and not off where it is stored. What does not
 * reach them is anything that needs the project: the Angular Language Service only attaches to
 * files on disk.
 *
 * So for each request in a template tab, the position is translated into the .ts file and the
 * editor is asked what the providers registered for that file would answer. The Angular Language
 * Service is one of them, and it understands inline templates. Ranges in the answer are then
 * translated back. Nothing here depends on Angular directly; without its extension installed the
 * forwarded requests simply come back empty.
 */
export function registerForwarding(engine: SyncEngine, log: vscode.LogOutputChannel): vscode.Disposable {
  // Angular template tabs, and React markup tabs whose real home is a .tsx/.jsx file.
  const templates: vscode.DocumentSelector = [
    { scheme: SCHEME, language: 'html' },
    { scheme: SCHEME, language: 'typescriptreact' },
    { scheme: SCHEME, language: 'javascriptreact' },
  ];
  const probes = new Probes();

  const enabled = (document: vscode.TextDocument) =>
    vscode.workspace.getConfiguration('edit3', document).get<boolean>('forwardLanguageFeatures', true);

  /** Runs one forwarded request, turning any failure into "no answer" for the feature at hand. */
  async function forward<T>(
    document: vscode.TextDocument,
    token: vscode.CancellationToken,
    request: (mapping: PartMapping) => Promise<T | undefined>,
  ): Promise<T | undefined> {
    if (!enabled(document)) {
      return undefined;
    }
    try {
      const mapping = await engine.mapping(document);
      if (!mapping || token.isCancellationRequested) {
        return undefined;
      }
      return await request(mapping);
    } catch (error) {
      log.debug(`Forwarded request failed for ${document.uri.toString()}`, error);
      return undefined;
    }
  }

  const completions = vscode.languages.registerCompletionItemProvider(
    templates,
    {
      async provideCompletionItems(document, position, token, context) {
        const probe = probes.key('completion', document, position);
        if (probes.isProbe(probe)) {
          return undefined;
        }
        return forward(document, token, async mapping => {
          const [forwarded, builtIn] = await Promise.all([
            vscode.commands.executeCommand<vscode.CompletionList | undefined>(
              'vscode.executeCompletionItemProvider',
              mapping.source.uri,
              mapping.toSource(position),
              context.triggerCharacter,
            ),
            // The answer for the .ts file already contains plain HTML suggestions, and this tab
            // gets the same ones from the built-in HTML support. Ask what the tab offers without
            // us, so that the duplicates can be dropped.
            probes.run(probe, () =>
              vscode.commands.executeCommand<vscode.CompletionList | undefined>(
                'vscode.executeCompletionItemProvider',
                document.uri,
                position,
                context.triggerCharacter,
              ),
            ),
          ]);
          if (!forwarded?.items.length) {
            return undefined;
          }
          const known = new Set(builtIn?.items.map(labelOf));
          const items: vscode.CompletionItem[] = [];
          for (const item of forwarded.items) {
            if (known.has(labelOf(item))) {
              continue;
            }
            const translated = translateCompletion(item, mapping);
            if (translated) {
              items.push(translated);
            }
          }
          return new vscode.CompletionList(items, forwarded.isIncomplete);
        });
      },
    },
    // The characters the Angular Language Service and TypeScript complete on.
    '<',
    '.',
    '*',
    '[',
    '(',
    '$',
    '|',
    '@',
    '"',
    "'",
    '/',
  );

  const hovers = vscode.languages.registerHoverProvider(templates, {
    async provideHover(document, position, token) {
      const probe = probes.key('hover', document, position);
      if (probes.isProbe(probe)) {
        return undefined;
      }
      return forward(document, token, async mapping => {
        const [forwarded, builtIn] = await Promise.all([
          vscode.commands.executeCommand<vscode.Hover[] | undefined>(
            'vscode.executeHoverProvider',
            mapping.source.uri,
            mapping.toSource(position),
          ),
          probes.run(probe, () =>
            vscode.commands.executeCommand<vscode.Hover[] | undefined>(
              'vscode.executeHoverProvider',
              document.uri,
              position,
            ),
          ),
        ]);
        const known = new Set((builtIn ?? []).map(hoverText));
        const fresh = (forwarded ?? []).filter(hover => !known.has(hoverText(hover)));
        if (fresh.length === 0) {
          return undefined;
        }
        const range = fresh.map(hover => hover.range && mapping.toVirtualRange(hover.range)).find(Boolean);
        return new vscode.Hover(
          fresh.flatMap(hover => hover.contents),
          range,
        );
      });
    },
  });

  const definitions = vscode.languages.registerDefinitionProvider(templates, {
    provideDefinition(document, position, token) {
      return forward(document, token, async mapping => {
        const found = await vscode.commands.executeCommand<(vscode.Location | vscode.LocationLink)[] | undefined>(
          'vscode.executeDefinitionProvider',
          mapping.source.uri,
          mapping.toSource(position),
        );
        return found?.map(entry => translateLink(entry, mapping, document.uri));
      });
    },
  });

  const references = vscode.languages.registerReferenceProvider(templates, {
    provideReferences(document, position, _context, token) {
      return forward(document, token, async mapping => {
        const found = await vscode.commands.executeCommand<vscode.Location[] | undefined>(
          'vscode.executeReferenceProvider',
          mapping.source.uri,
          mapping.toSource(position),
        );
        return found?.map(location => translateLocation(location, mapping, document.uri));
      });
    },
  });

  const signatures = vscode.languages.registerSignatureHelpProvider(
    templates,
    {
      provideSignatureHelp(document, position, token, context) {
        return forward(document, token, mapping =>
          Promise.resolve(
            vscode.commands.executeCommand<vscode.SignatureHelp | undefined>(
              'vscode.executeSignatureHelpProvider',
              mapping.source.uri,
              mapping.toSource(position),
              context.triggerCharacter,
            ),
          ),
        );
      },
    },
    '(',
    ',',
  );

  const renames = vscode.languages.registerRenameProvider(templates, {
    // Answering "nothing to rename here" lets the editor fall back to the built-in HTML rename,
    // which is the one that renames a tag together with its closing tag.
    prepareRename(document, position, token) {
      return forward(document, token, async mapping => {
        const prepared = await vscode.commands.executeCommand<
          { range: vscode.Range; placeholder: string } | undefined
        >('vscode.prepareRename', mapping.source.uri, mapping.toSource(position));
        const range = prepared && mapping.toVirtualRange(prepared.range);
        return range ? { range, placeholder: prepared.placeholder } : undefined;
      });
    },
    // The edit targets the .ts file. Changes it makes inside the template flow back into this
    // tab through the normal mirroring.
    provideRenameEdits(document, position, newName, token) {
      return forward(document, token, mapping =>
        Promise.resolve(
          vscode.commands.executeCommand<vscode.WorkspaceEdit | undefined>(
            'vscode.executeDocumentRenameProvider',
            mapping.source.uri,
            mapping.toSource(position),
            newName,
          ),
        ),
      );
    },
  });

  const quickFixes = vscode.languages.registerCodeActionsProvider(
    templates,
    {
      provideCodeActions(document, range, _context, token) {
        return forward(document, token, async mapping => {
          // Only quick fixes. The .ts side would also offer refactorings such as "extract to
          // constant" for the string literal, which make no sense from inside the template.
          const actions = await vscode.commands.executeCommand<(vscode.CodeAction | vscode.Command)[] | undefined>(
            'vscode.executeCodeActionProvider',
            mapping.source.uri,
            mapping.toSourceRange(range),
            vscode.CodeActionKind.QuickFix.value,
            20,
          );
          return actions?.filter((action): action is vscode.CodeAction => 'title' in action && 'kind' in action);
        });
      },
    },
    { providedCodeActionKinds: [vscode.CodeActionKind.QuickFix] },
  );

  return vscode.Disposable.from(
    completions,
    hovers,
    definitions,
    references,
    signatures,
    renames,
    quickFixes,
    mirrorDiagnostics(engine, enabled),
  );
}

/**
 * Errors are reported against the source file. This copies the ones that fall inside a
 * mirrored region onto the matching virtual document, so they also show up where the user is
 * typing: Angular template errors, and TypeScript errors in JSX or in `#{...}` expressions.
 */
function mirrorDiagnostics(
  engine: SyncEngine,
  enabled: (document: vscode.TextDocument) => boolean,
): vscode.Disposable {
  const collection = vscode.languages.createDiagnosticCollection('edit3');

  const refresh = async (document: vscode.TextDocument) => {
    if (document.isClosed || !parsePartUri(document.uri) || !enabled(document)) {
      collection.delete(document.uri);
      return;
    }
    const mapping = await engine.mapping(document);
    if (document.isClosed) {
      collection.delete(document.uri);
      return;
    }
    if (!mapping) {
      // Out of step for a moment. Keep what is shown until the next sync reports in.
      return;
    }
    const mirrored: vscode.Diagnostic[] = [];
    for (const diagnostic of vscode.languages.getDiagnostics(mapping.source.uri)) {
      const range = mapping.toVirtualRange(diagnostic.range);
      if (!range) {
        continue;
      }
      const copy = new vscode.Diagnostic(range, diagnostic.message, diagnostic.severity);
      copy.source = diagnostic.source;
      copy.code = diagnostic.code;
      copy.tags = diagnostic.tags;
      copy.relatedInformation = diagnostic.relatedInformation;
      mirrored.push(copy);
    }
    collection.set(document.uri, mirrored);
  };

  const refreshSafely = (document: vscode.TextDocument) => void refresh(document).catch(() => undefined);

  return vscode.Disposable.from(
    collection,
    vscode.languages.onDidChangeDiagnostics(event => {
      for (const uri of event.uris) {
        if (uri.scheme !== SCHEME) {
          engine.partsOf(uri).forEach(refreshSafely);
        }
      }
    }),
    engine.onDidSync(uri => {
      const document = vscode.workspace.textDocuments.find(open => open.uri.toString() === uri.toString());
      if (document && parsePartUri(uri)) {
        refreshSafely(document);
      } else {
        collection.delete(uri);
      }
    }),
  );
}

// ---------------------------------------------------------------------------------------------
// translation of results
// ---------------------------------------------------------------------------------------------

function labelOf(item: vscode.CompletionItem): string {
  return typeof item.label === 'string' ? item.label : item.label.label;
}

function hoverText(hover: vscode.Hover): string {
  return hover.contents
    .map(content => (typeof content === 'string' ? content : content.value))
    .join('\n');
}

/** Rewrites the ranges of a completion item for the virtual tab. Drops the item if one cannot be placed. */
function translateCompletion(item: vscode.CompletionItem, mapping: PartMapping): vscode.CompletionItem | undefined {
  if (item.range) {
    if (item.range instanceof vscode.Range) {
      const range = mapping.toVirtualRange(item.range);
      if (!range) {
        return undefined;
      }
      item.range = range;
    } else {
      const inserting = mapping.toVirtualRange(item.range.inserting);
      const replacing = mapping.toVirtualRange(item.range.replacing);
      if (!inserting || !replacing) {
        return undefined;
      }
      item.range = { inserting, replacing };
    }
  }
  // These would be applied to this tab, but they describe places in the .ts file (an added
  // import, typically). Dropping them is safe; the import is then offered as a quick fix.
  item.additionalTextEdits = undefined;
  item.textEdit = undefined;
  return item;
}

function translateLocation(location: vscode.Location, mapping: PartMapping, tab: vscode.Uri): vscode.Location {
  if (location.uri.toString() === mapping.source.uri.toString()) {
    const range = mapping.toVirtualRange(location.range);
    if (range) {
      return new vscode.Location(tab, range);
    }
  }
  return location;
}

function translateLink(
  entry: vscode.Location | vscode.LocationLink,
  mapping: PartMapping,
  tab: vscode.Uri,
): vscode.LocationLink {
  const link: vscode.LocationLink =
    'targetUri' in entry
      ? { ...entry }
      : { targetUri: entry.uri, targetRange: entry.range, targetSelectionRange: entry.range };
  if (link.originSelectionRange) {
    link.originSelectionRange = mapping.toVirtualRange(link.originSelectionRange);
  }
  if (link.targetUri.toString() === mapping.source.uri.toString()) {
    const targetRange = mapping.toVirtualRange(link.targetRange);
    if (targetRange) {
      const selection = link.targetSelectionRange && mapping.toVirtualRange(link.targetSelectionRange);
      link.targetUri = tab;
      link.targetRange = targetRange;
      link.targetSelectionRange = selection ?? targetRange;
    }
  }
  return link;
}

// ---------------------------------------------------------------------------------------------
// probes
// ---------------------------------------------------------------------------------------------

/**
 * Asking the editor "what do the providers of this tab answer?" from inside one of those
 * providers calls that provider again. A probe marks the nested call so it can step aside.
 */
class Probes {
  private readonly expected = new Map<string, Set<object>>();

  key(feature: string, document: vscode.TextDocument, position: vscode.Position): string {
    return `${feature}|${document.uri.toString()}|${document.version}|${position.line}:${position.character}`;
  }

  /** True if this provider call is the nested one. Each probe is recognised once. */
  isProbe(key: string): boolean {
    const markers = this.expected.get(key);
    if (!markers?.size) {
      return false;
    }
    const [first] = markers;
    markers.delete(first);
    if (markers.size === 0) {
      this.expected.delete(key);
    }
    return true;
  }

  async run<T>(key: string, request: () => Thenable<T>): Promise<T | undefined> {
    const marker = {};
    let markers = this.expected.get(key);
    if (!markers) {
      markers = new Set();
      this.expected.set(key, markers);
    }
    markers.add(marker);
    try {
      return await request();
    } catch {
      return undefined;
    } finally {
      // If the nested call never came, do not leave the marker behind to swallow a real request.
      const remaining = this.expected.get(key);
      remaining?.delete(marker);
      if (remaining?.size === 0) {
        this.expected.delete(key);
      }
    }
  }
}
