export interface BrowserViewFile {
	path: string;
	role: "response" | "snapshot" | "rendered" | "markdown" | "text" | "screenshot" | "resource";
	contentType: string;
	bytes: number;
	sha256: string;
	sourceUrl?: string;
}

export interface BrowserViewOriginal {
	url: string;
	status: number;
	contentType: string;
	capturedAt: string;
	path: string;
}

/** Describes files from one retained inspection, never a later reacquisition. */
export interface BrowserViewManifest {
	version: 1;
	url: string;
	title: string;
	capturedAt: string;
	original?: BrowserViewOriginal;
	files: BrowserViewFile[];
	warnings: string[];
}

/** A session-owned immutable view that can be passed to another task agent. */
export interface BrowserViewReference {
	artifact: string;
	url: string;
	capturedAt: string;
	characters: number;
	bytes: number;
}

/** Trusted extension access; these paths never come from a model-authored manifest. */
export interface ResolvedBrowserView {
	reference: BrowserViewReference;
	manifest: BrowserViewManifest;
	files: Array<BrowserViewFile & { absolutePath: string }>;
}
