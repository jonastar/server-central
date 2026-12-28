// Sign in through the real login form — seeding the token into localStorage
// doesn't get past it. Used by scripts run via ui.sh.
export async function login(page, {
    base = process.env.BASE_URL,
    user = process.env.SC_USER,
    pass = process.env.SC_PASS,
} = {}) {
    await page.goto(base);
    await page.waitForSelector("input");
    const inputs = page.locator("input");
    await inputs.nth(0).fill(user);
    await inputs.nth(1).fill(pass);
    await page.getByRole("button", { name: "Sign in" }).click();
    await page.getByRole("button", { name: "Sign out" }).waitFor({ timeout: 10_000 });
}
