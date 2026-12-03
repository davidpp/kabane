import type { Result } from "@kabane/extension";
import { err, ok, tryCatch } from "./result";

export namespace Service {
	const parseOrigin = (value: unknown): Result<string> => {
		const url = typeof value === "string" ? URL.parse(value) : null;
		if (
			url?.protocol !== "https:" ||
			url.username ||
			url.password ||
			url.pathname !== "/" ||
			url.search ||
			url.hash
		)
			return err(
				new Error(
					"--wait-for needs an HTTPS origin such as https://api.example.com (no credentials, path, query or fragment)",
				),
			);
		return ok(url.origin);
	};

	export const option = (
		value: unknown,
	): Result<{ serviceOrigin?: string }> => {
		if (value === undefined) return ok({});
		const origin = parseOrigin(value);
		return origin.ok ? ok({ serviceOrigin: origin.value }) : origin;
	};

	export const probe = async (value: string): Promise<Result<void>> => {
		// A synced row can come from another device. Validate it at the network boundary too.
		const parsed = parseOrigin(value);
		if (!parsed.ok) return parsed;
		return tryCatch(async () => {
			await fetch(parsed.value, {
				method: "HEAD",
				credentials: "omit",
				redirect: "manual",
				signal: AbortSignal.timeout(2000),
			});
		});
	};
}
