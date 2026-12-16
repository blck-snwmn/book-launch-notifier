import { setupNetwork } from "@msw/cloudflare";
import { env } from "cloudflare:workers";
import { http, HttpResponse } from "msw";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import worker from ".";

const FEED_URL = "https://books.test/feed.rdf";
const DAY_MS = 24 * 60 * 60 * 1000;

type Item = {
	title: string;
	date: string;
	link: string;
	expiration: number;
};

const network = setupNetwork();

beforeAll(() => network.enable());
afterEach(() => network.resetHandlers());
afterAll(() => network.disable());

beforeEach(async () => {
	const { keys } = await env.BOOK_LAUNCH.list();
	await Promise.all(keys.map((key) => env.BOOK_LAUNCH.delete(key.name)));
});

function startOfTodayUtc(): number {
	const now = new Date();
	return Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
}

function feed(items: { title: string; date: string; link: string }[]): string {
	const entries = items
		.map(
			(item) => `
		<item>
			<title>${item.title}</title>
			<link>${item.link}</link>
			<dc:date>${item.date}</dc:date>
		</item>`,
		)
		.join("");

	return `<rdf:RDF xmlns="http://purl.org/rss/1.0/" xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:dc="http://purl.org/dc/elements/1.1/">${entries}
	</rdf:RDF>`;
}

async function request(method: string, path: string): Promise<Response> {
	return await worker.fetch(new Request(new URL(path, "https://worker.test"), { method }), {
		...env,
		URL: FEED_URL,
	});
}

describe("POST /items", () => {
	it("saves only new, unexpired books to KV with an expiration", async () => {
		const tomorrow = new Date(startOfTodayUtc() + DAY_MS).toISOString();
		const threeDaysAgo = new Date(startOfTodayUtc() - 3 * DAY_MS).toISOString();
		network.use(
			http.get(FEED_URL, () =>
				HttpResponse.text(
					feed([
						{ title: "New", date: tomorrow, link: "https://books.test/books/1?ref=rss" },
						{ title: "Saved", date: tomorrow, link: "https://books.test/books/2" },
						{ title: "Expired", date: threeDaysAgo, link: "https://books.test/books/3" },
					]),
				),
			),
		);
		await env.BOOK_LAUNCH.put("/books/2", "{}");

		const response = await request("POST", "/items");

		const expiration = Math.floor((Date.parse(tomorrow) + DAY_MS) / 1000);
		const expected: Item = {
			title: "New",
			date: tomorrow,
			link: "https://books.test/books/1",
			expiration,
		};
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual([expected]);

		expect(await env.BOOK_LAUNCH.get("/books/1", "json")).toEqual(expected);
		expect(await env.BOOK_LAUNCH.get("/books/2")).toBe("{}");
		expect(await env.BOOK_LAUNCH.get("/books/3")).toBeNull();
		const { keys } = await env.BOOK_LAUNCH.list({ prefix: "/books/1" });
		expect(keys).toEqual([{ name: "/books/1", expiration }]);
	});
});

describe("GET /items", () => {
	it("returns only the books released on the requested day", async () => {
		const today = new Date(startOfTodayUtc() + 12 * 60 * 60 * 1000).toISOString();
		const tomorrow = new Date(startOfTodayUtc() + DAY_MS + 12 * 60 * 60 * 1000).toISOString();
		const todayItem: Item = {
			title: "Today",
			date: today,
			link: "https://books.test/books/1",
			expiration: 0,
		};
		const tomorrowItem: Item = {
			title: "Tomorrow",
			date: tomorrow,
			link: "https://books.test/books/2",
			expiration: 0,
		};
		await env.BOOK_LAUNCH.put("/books/1", JSON.stringify(todayItem));
		await env.BOOK_LAUNCH.put("/books/2", JSON.stringify(tomorrowItem));

		const todayResponse = await request("GET", "/items?offset=0");
		const tomorrowResponse = await request("GET", "/items?offset=1");

		expect(todayResponse.status).toBe(200);
		expect(await todayResponse.json()).toMatchObject({ items: [todayItem] });
		expect(await tomorrowResponse.json()).toMatchObject({ items: [tomorrowItem] });
	});

	it("rejects an offset that is not a number", async () => {
		const response = await request("GET", "/items?offset=abc");

		expect(response.status).toBe(400);
	});
});
