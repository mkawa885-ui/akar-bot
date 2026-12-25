import { Context, InlineKeyboard, InputFile } from "grammy";
import fs from "fs";
import path from "path";
import { prisma } from "../db";
import { isAdmin } from "../config";
import { t } from "../texts";
import { buildPurchaseSummary } from "./user";

const adminState = new Map<number, { action: string; data?: any }>();
const lastUsersList = new Map<number, string>();

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function formatStockItemsForExport(items: { content: string }[]): string {
  const isMultiLine = items.some((i) => i.content.includes("\n"));
  return isMultiLine
    ? items.map((i) => i.content.trim()).join("\n\n------------------------------\n\n")
    : items.map((i) => i.content.trim()).join("\n");
}

function sanitizeFilename(name: string): string {
  const cleaned = name
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, "_")
    .replace(/\s+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_|_$/g, "")
    .slice(0, 60);
  return cleaned || "stock";
}

async function sendReturnedStockFile(
  ctx: Context,
  chatId: number,
  title: string,
  items: { content: string }[],
  caption: string
) {
  const content = formatStockItemsForExport(items);
  const date = new Date().toISOString().slice(0, 10);
  const fileName = `deleted-${sanitizeFilename(title)}-${date}.txt`;
  const safeCaption = caption.length > 1024 ? caption.slice(0, 1021) + "..." : caption;
  await ctx.api.sendDocument(chatId, new InputFile(Buffer.from(content, "utf-8"), fileName), {
    caption: safeCaption,
  });
}

async function sendReturnedStockMessages(
  ctx: Context,
  chatId: number,
  header: string,
  items: { content: string }[]
) {
  const isMultiLine = items.some((i) => i.content.includes("\n"));
  const separator = isMultiLine ? "\n\n------------------------------\n\n" : "\n";
  const escapedHeader = escapeHtml(header);
  const maxBodyLen = 3500;

  const chunks: { raw: string; escaped: string }[] = [];
  let currentRaw = "";
  let currentEscaped = "";

  for (const item of items) {
    const raw = item.content.trim();
    const escapedItem = escapeHtml(raw);
    if (!currentEscaped) {
      if (escapedItem.length <= maxBodyLen) {
        currentRaw = raw;
        currentEscaped = escapedItem;
      } else {
        const rawPieces = raw.match(/[\s\S]{1,1500}/g) || [];
        for (const piece of rawPieces) {
          chunks.push({ raw: piece, escaped: escapeHtml(piece) });
        }
      }
    } else if ((currentEscaped + separator + escapedItem).length <= maxBodyLen) {
      currentRaw += separator + raw;
      currentEscaped += separator + escapedItem;
    } else {
      chunks.push({ raw: currentRaw, escaped: currentEscaped });
      if (escapedItem.length <= maxBodyLen) {
        currentRaw = raw;
        currentEscaped = escapedItem;
      } else {
        currentRaw = "";
        currentEscaped = "";
        const rawPieces = raw.match(/[\s\S]{1,1500}/g) || [];
        for (const piece of rawPieces) {
          chunks.push({ raw: piece, escaped: escapeHtml(piece) });
        }
      }
    }
  }
  if (currentEscaped) chunks.push({ raw: currentRaw, escaped: currentEscaped });

  for (let idx = 0; idx < chunks.length; idx++) {
    const prefix = idx === 0 ? `${escapedHeader}\n\n` : "";
    const msg = `${prefix}<code>${chunks[idx].escaped}</code>`;
    try {
      await ctx.api.sendMessage(chatId, msg, { parse_mode: "HTML" });
    } catch {
      const plainPrefix = idx === 0 ? `${header}\n\n` : "";
      await ctx.api.sendMessage(chatId, `${plainPrefix}${chunks[idx].raw}`.slice(0, 4096));
    }
  }
}

export function getAdminState(userId: number) {
  return adminState.get(userId);
}

export function clearAdminState(userId: number) {
  adminState.delete(userId);
}

export async function handleAdminPanel(ctx: Context) {
  if (!isAdmin(ctx.from!.id)) return;
  if (ctx.callbackQuery) await ctx.answerCallbackQuery();

  const kb = new InlineKeyboard()
    // Products & Stock
    .text(t.addCategory, "admin_add_cat").text("📁 Add Sub-Category", "admin_add_subcat").row()
    .text(t.addProduct, "admin_add_prod").row()
    .text(t.addStock, "admin_add_stock").text(t.deleteStock, "admin_del_stock").row()
    .text(t.toggleProduct, "admin_toggle_prod").text(t.changePrice, "admin_change_price").row()
    .text(t.deleteCategory, "admin_del_cat").text("🗑️ Delete Sub-Category", "admin_del_subcat").row()
    .text(t.deleteProduct, "admin_del_prod").row()
    // Orders & Inventory
    .text(t.pendingOrders, "admin_pending").text(t.searchStock, "admin_search").row()
    .text(t.inventory, "admin_inventory").text(t.stats, "admin_stats").row()
    .text("📊 Sales Report", "admin_sales_report").row()
    // Users
    .text(t.manageUsers, "admin_users").text(t.broadcast, "admin_broadcast").row()
    // System
    .text(t.exportDb, "admin_export_db").text(t.restoreDb, "admin_restore_db").row()
    .text(t.back, "back_main");

  await ctx.editMessageText(t.adminWelcome, { reply_markup: kb });
}

export async function handleAdminCallback(ctx: Context) {
  if (!isAdmin(ctx.from!.id)) return;
  await ctx.answerCallbackQuery();

  const data = ctx.callbackQuery!.data!;

  // Clear state unless mid-flow callback
  const keepPrefixes = ["admin_delivery_", "admin_prod_cat_", "admin_stock_prod_", "admin_stockcat_", "admin_subcat_parent_", "admin_delstockcat_", "admin_togcat_", "admin_pricecat_", "admin_delprodcat_", "admin_delcatcat_", "admin_users_"];
  if (!keepPrefixes.some(p => data.startsWith(p)) && data !== "admin_cancel" && data !== "admin_confirmstock" && data !== "admin_confirmbcast" && data !== "admin_delivery_auto" && data !== "admin_delivery_manual") {
    clearAdminState(ctx.from!.id);
  }

  if (data === "admin_cancel") {
    clearAdminState(ctx.from!.id);
    await handleAdminPanel(ctx);
    return;
  } else if (data === "admin_confirmstock") {
    const state = adminState.get(ctx.from!.id);
    if (state?.action === "confirm_stock" && state.data?.items) {
      const product = await prisma.product.findUnique({ where: { id: state.data.productId } });
      await prisma.stockItem.createMany({
        data: state.data.items.map((content: string) => ({
          content,
          productId: state.data.productId,
        })),
      });
      clearAdminState(ctx.from!.id);
      const totalStock = await prisma.stockItem.count({
        where: { productId: state.data.productId, sold: false },
      });
      await ctx.api.sendMessage(ctx.from!.id, `${t.stockAddedTo(state.data.items.length, product?.title || "?")}\n\n📦 Total stock: ${totalStock}`);
    }
    return;
  } else if (data === "admin_confirmbcast") {
    const state = adminState.get(ctx.from!.id);
    if (state?.action === "confirm_broadcast" && state.data?.message) {
      const audience = state.data.audience || "all";
      const where: any = {};
      if (audience === "standard") where.role = "standard";
      else if (audience === "vip") where.role = "vip";
      else if (audience === "dwkandar") where.role = "dwkandar";
      else if (audience === "jama3at") where.role = "jama3at";
      const users = await prisma.user.findMany({ where });
      let sent = 0;
      for (const user of users) {
        try {
          await ctx.api.sendMessage(Number(user.telegramId), state.data.message);
          sent++;
        } catch {}
      }
      clearAdminState(ctx.from!.id);
      const label = audience === "all" ? "" : audience === "vip" ? " VIP" : audience === "dwkandar" ? " Dwkandar" : audience === "jama3at" ? " Jama3at" : " Standard";
      const kb = new InlineKeyboard().text(t.back, "back_admin");
      await ctx.editMessageText(`✅ Message sent to ${sent}${label} users.`, { reply_markup: kb });
    }
    return;
  } else if (data === "admin_add_cat") {
    adminState.set(ctx.from!.id, { action: "add_category" });
    const kb = new InlineKeyboard().text(t.cancel, "admin_cancel");
    await ctx.editMessageText(t.enterCategoryName, { reply_markup: kb });
  } else if (data === "admin_add_subcat") {
    const categories = await prisma.category.findMany({ where: { parentId: null }, orderBy: { name: "asc" } });
    if (categories.length === 0) {
      const kb = new InlineKeyboard().text(t.back, "back_admin");
      await ctx.editMessageText(t.noCategories, { reply_markup: kb });
      return;
    }
    const kb = new InlineKeyboard();
    for (const cat of categories) {
      kb.text(cat.name, `admin_subcat_parent_${cat.id}`).row();
    }
    kb.text(t.back, "back_admin");
    await ctx.editMessageText("Select parent category:", { reply_markup: kb });
  } else if (data.startsWith("admin_subcat_parent_")) {
    const parentId = parseInt(data.replace("admin_subcat_parent_", ""));
    adminState.set(ctx.from!.id, { action: "add_subcategory", data: { parentId } });
    const kb = new InlineKeyboard().text(t.cancel, "admin_cancel");
    await ctx.editMessageText("Enter sub-category name:", { reply_markup: kb });
  } else if (data === "admin_add_prod") {
    const categories = await prisma.category.findMany();
    if (categories.length === 0) {
      const kb = new InlineKeyboard().text(t.back, "back_admin");
      await ctx.editMessageText(t.noCategories, { reply_markup: kb });
      return;
    }
    const kb = new InlineKeyboard();
    for (const cat of categories) {
      kb.text(cat.name, `admin_prod_cat_${cat.id}`).row();
    }
    kb.text(t.back, "back_admin");
    await ctx.editMessageText(t.selectCategoryForProduct, { reply_markup: kb });
  } else if (data.startsWith("admin_prod_cat_")) {
    const catId = parseInt(data.replace("admin_prod_cat_", ""));
    adminState.set(ctx.from!.id, { action: "add_product_title", data: { categoryId: catId } });
    const kb = new InlineKeyboard().text(t.cancel, "admin_cancel");
    await ctx.editMessageText(t.enterProductTitle, { reply_markup: kb });
  } else if (data === "admin_add_stock") {
    const categories = await prisma.category.findMany({
      where: { parentId: null },
      orderBy: { name: "asc" },
    });
    if (categories.length === 0) {
      const kb = new InlineKeyboard().text(t.back, "back_admin");
      await ctx.editMessageText(t.noCategories, { reply_markup: kb });
      return;
    }
    const kb = new InlineKeyboard();
    for (const cat of categories) {
      kb.text(cat.name, `admin_stockcat_${cat.id}`).row();
    }
    kb.text(t.back, "back_admin");
    await ctx.editMessageText(t.selectCategory, { reply_markup: kb });
  } else if (data.startsWith("admin_stockcat_")) {
    const catId = parseInt(data.replace("admin_stockcat_", ""));
    const category = await prisma.category.findUnique({
      where: { id: catId },
      include: { children: { orderBy: { name: "asc" } } },
    });
    if (!category) return;

    // If has sub-categories, show them
    if (category.children.length > 0) {
      const kb = new InlineKeyboard();
      for (const sub of category.children) {
        kb.text(sub.name, `admin_stockcat_${sub.id}`).row();
      }
      const backTarget = category.parentId ? `admin_stockcat_${category.parentId}` : "admin_add_stock";
      kb.text(t.back, backTarget);
      await ctx.editMessageText(t.selectCategory, { reply_markup: kb });
      return;
    }

    // Otherwise show products
    const products = await prisma.product.findMany({
      where: { categoryId: catId },
      orderBy: { price: "asc" },
    });
    if (products.length === 0) {
      const backTarget = category.parentId ? `admin_stockcat_${category.parentId}` : "admin_add_stock";
      const kb = new InlineKeyboard().text(t.back, backTarget);
      await ctx.editMessageText(t.noProducts, { reply_markup: kb });
      return;
    }
    const kb = new InlineKeyboard();
    for (const prod of products) {
      kb.text(prod.title, `admin_stock_prod_${prod.id}`).row();
    }
    const backTarget = category.parentId ? `admin_stockcat_${category.parentId}` : "admin_add_stock";
    kb.text(t.back, backTarget);
    await ctx.editMessageText(t.selectProductForStock, { reply_markup: kb });
  } else if (data.startsWith("admin_stock_prod_")) {
    const prodId = parseInt(data.replace("admin_stock_prod_", ""));
    adminState.set(ctx.from!.id, { action: "add_stock", data: { productId: prodId } });
    const kb = new InlineKeyboard().text(t.cancel, "admin_cancel");
    await ctx.editMessageText(t.enterStockItems, { reply_markup: kb });
  } else if (data === "admin_del_stock") {
    const categories = await prisma.category.findMany({
      where: { parentId: null },
      orderBy: { name: "asc" },
    });
    if (categories.length === 0) {
      const kb = new InlineKeyboard().text(t.back, "back_admin");
      await ctx.editMessageText(t.noCategories, { reply_markup: kb });
      return;
    }
    const kb = new InlineKeyboard();
    for (const cat of categories) {
      kb.text(cat.name, `admin_delstockcat_${cat.id}`).row();
    }
    kb.text(t.back, "back_admin");
    await ctx.editMessageText(t.selectCategory, { reply_markup: kb });
  } else if (data.startsWith("admin_delstockcat_")) {
    const catId = parseInt(data.replace("admin_delstockcat_", ""));
    const category = await prisma.category.findUnique({
      where: { id: catId },
      include: { children: { orderBy: { name: "asc" } } },
    });
    if (!category) return;

    if (category.children.length > 0) {
      const kb = new InlineKeyboard();
      for (const sub of category.children) {
        kb.text(sub.name, `admin_delstockcat_${sub.id}`).row();
      }
      const backTarget = category.parentId ? `admin_delstockcat_${category.parentId}` : "admin_del_stock";
      kb.text(t.back, backTarget);
      await ctx.editMessageText(t.selectCategory, { reply_markup: kb });
      return;
    }

    const products = await prisma.product.findMany({
      where: { categoryId: catId },
      include: { stockItems: { where: { sold: false } } },
      orderBy: { price: "asc" },
    });
    if (products.length === 0) {
      const backTarget = category.parentId ? `admin_delstockcat_${category.parentId}` : "admin_del_stock";
      const kb = new InlineKeyboard().text(t.back, backTarget);
      await ctx.editMessageText(t.noProducts, { reply_markup: kb });
      return;
    }
    const kb = new InlineKeyboard();
    for (const prod of products) {
      kb.text(`${prod.title} (${prod.stockItems.length})`, `admin_delstock_${prod.id}`).row();
    }
    const backTarget = category.parentId ? `admin_delstockcat_${category.parentId}` : "admin_del_stock";
    kb.text(t.back, backTarget);
    await ctx.editMessageText(t.selectProductForStockDelete, { reply_markup: kb });
  } else if (data.startsWith("admin_delstock_")) {
    const prodId = parseInt(data.replace("admin_delstock_", ""));
    const prod = await prisma.product.findUnique({ where: { id: prodId } });
    if (!prod) return;
    const available = await prisma.stockItem.count({ where: { productId: prodId, sold: false } });
    const kb = new InlineKeyboard()
      .text(t.deleteUnsoldStock, `admin_clearstock_unsold_${prodId}`).row()
      .text(t.deleteAllStock, `admin_clearstock_all_${prodId}`).row()
      .text(t.back, "admin_del_stock");
    await ctx.editMessageText(t.stockDeleteOptions(prod.title, available), { reply_markup: kb });
  } else if (data.startsWith("admin_clearstock_")) {
    const parts = data.replace("admin_clearstock_", "").split("_");
    const type = parts[0];
    const prodId = parseInt(parts[1]);
    const where = type === "all" ? { productId: prodId } : { productId: prodId, sold: false };
    const prod = await prisma.product.findUnique({ where: { id: prodId } });
    const unsoldItems = await prisma.stockItem.findMany({
      where: { productId: prodId, sold: false },
      orderBy: { createdAt: "asc" },
    });
    const title = prod?.title || "?";
    if (unsoldItems.length > 0) {
      try {
        await sendReturnedStockFile(
          ctx,
          ctx.from!.id,
          title,
          unsoldItems,
          `📦 Deleted stock from "${title}" (${unsoldItems.length} unsold item(s))`
        );
      } catch (err) {
        console.error("Failed to send stock backup file:", err);
        await ctx.api.sendMessage(ctx.from!.id, `❌ Failed to send backup .txt file — stock for "${title}" was NOT deleted.`);
        return;
      }
    }
    const deleted = await prisma.stockItem.deleteMany({ where });
    try {
      await ctx.editMessageReplyMarkup({ reply_markup: { inline_keyboard: [] } });
    } catch {}
    if (unsoldItems.length > 0) {
      await sendReturnedStockMessages(
        ctx,
        ctx.from!.id,
        `✅ ${deleted.count} stock deleted from "${title}"`,
        unsoldItems
      );
    } else {
      await ctx.api.sendMessage(ctx.from!.id, `✅ ${deleted.count} stock deleted from "${title}"`);
    }
  } else if (data === "admin_toggle_prod") {
    const categories = await prisma.category.findMany({
      where: { parentId: null },
      orderBy: { name: "asc" },
    });
    if (categories.length === 0) {
      const kb = new InlineKeyboard().text(t.back, "back_admin");
      await ctx.editMessageText(t.noCategories, { reply_markup: kb });
      return;
    }
    const kb = new InlineKeyboard();
    for (const cat of categories) {
      kb.text(cat.name, `admin_togcat_${cat.id}`).row();
    }
    kb.text(t.back, "back_admin");
    await ctx.editMessageText(t.selectCategory, { reply_markup: kb });
  } else if (data.startsWith("admin_togcat_")) {
    const catId = parseInt(data.replace("admin_togcat_", ""));
    const category = await prisma.category.findUnique({
      where: { id: catId },
      include: { children: { orderBy: { name: "asc" } } },
    });
    if (!category) return;

    if (category.children.length > 0) {
      const kb = new InlineKeyboard();
      for (const sub of category.children) {
        kb.text(sub.name, `admin_togcat_${sub.id}`).row();
      }
      const backTarget = category.parentId ? `admin_togcat_${category.parentId}` : "admin_toggle_prod";
      kb.text(t.back, backTarget);
      await ctx.editMessageText(t.selectCategory, { reply_markup: kb });
      return;
    }

    const products = await prisma.product.findMany({
      where: { categoryId: catId },
      orderBy: { price: "asc" },
    });
    if (products.length === 0) {
      const backTarget = category.parentId ? `admin_togcat_${category.parentId}` : "admin_toggle_prod";
      const kb = new InlineKeyboard().text(t.back, backTarget);
      await ctx.editMessageText(t.noProducts, { reply_markup: kb });
      return;
    }
    const kb = new InlineKeyboard();
    for (const prod of products) {
      const status = prod.enabled ? "🟢" : "🔴";
      kb.text(`${status} ${prod.title}`, `admin_toggleprod_${prod.id}`).row();
    }
    const backTarget = category.parentId ? `admin_togcat_${category.parentId}` : "admin_toggle_prod";
    kb.text(t.back, backTarget);
    await ctx.editMessageText(t.selectProductToToggle, { reply_markup: kb });
  } else if (data.startsWith("admin_toggleprod_")) {
    const prodId = parseInt(data.replace("admin_toggleprod_", ""));
    const prod = await prisma.product.findUnique({ where: { id: prodId } });
    if (!prod) return;
    const updated = await prisma.product.update({
      where: { id: prodId },
      data: { enabled: !prod.enabled },
    });
    const togKb = new InlineKeyboard().text(t.back, "admin_toggle_prod");
    await ctx.editMessageText(
      updated.enabled ? t.productEnabled(updated.title) : t.productDisabled(updated.title),
      { reply_markup: togKb }
    );
  } else if (data === "admin_change_price") {
    const categories = await prisma.category.findMany({
      where: { parentId: null },
      orderBy: { name: "asc" },
    });
    if (categories.length === 0) {
      const kb = new InlineKeyboard().text(t.back, "back_admin");
      await ctx.editMessageText(t.noCategories, { reply_markup: kb });
      return;
    }
    const kb = new InlineKeyboard();
    for (const cat of categories) {
      kb.text(cat.name, `admin_pricecat_${cat.id}`).row();
    }
    kb.text(t.back, "back_admin");
    await ctx.editMessageText(t.selectCategory, { reply_markup: kb });
  } else if (data.startsWith("admin_pricecat_")) {
    const catId = parseInt(data.replace("admin_pricecat_", ""));
    const category = await prisma.category.findUnique({
      where: { id: catId },
      include: { children: { orderBy: { name: "asc" } } },
    });
    if (!category) return;

    if (category.children.length > 0) {
      const kb = new InlineKeyboard();
      for (const sub of category.children) {
        kb.text(sub.name, `admin_pricecat_${sub.id}`).row();
      }
      const backTarget = category.parentId ? `admin_pricecat_${category.parentId}` : "admin_change_price";
      kb.text(t.back, backTarget);
      await ctx.editMessageText(t.selectCategory, { reply_markup: kb });
      return;
    }

    const products = await prisma.product.findMany({
      where: { categoryId: catId },
      include: { category: true },
      orderBy: { price: "asc" },
    });
    if (products.length === 0) {
      const backTarget = category.parentId ? `admin_pricecat_${category.parentId}` : "admin_change_price";
      const kb = new InlineKeyboard().text(t.back, backTarget);
      await ctx.editMessageText(t.noProducts, { reply_markup: kb });
      return;
    }
    const kb = new InlineKeyboard();
    for (const prod of products) {
      const priceInfo = `${prod.price.toLocaleString()}${prod.vipPrice != null ? ` / VIP: ${prod.vipPrice.toLocaleString()}` : ""}${prod.dwkandarPrice != null ? ` / DWK: ${prod.dwkandarPrice.toLocaleString()}` : ""}${prod.jama3atPrice != null ? ` / J3T: ${prod.jama3atPrice.toLocaleString()}` : ""}`;
      kb.text(`${prod.title} (${priceInfo})`, `admin_priceprod_${prod.id}`).row();
    }
    const backTarget = category.parentId ? `admin_pricecat_${category.parentId}` : "admin_change_price";
    kb.text(t.back, backTarget);
    await ctx.editMessageText(t.selectProductToChangePrice, { reply_markup: kb });
  } else if (data.startsWith("admin_priceprod_")) {
    const prodId = parseInt(data.replace("admin_priceprod_", ""));
    const prod = await prisma.product.findUnique({ where: { id: prodId }, include: { category: true } });
    if (!prod) return;
    const backTarget = `admin_pricecat_${prod.categoryId}`;
    const kb = new InlineKeyboard()
      .text(t.changeStandardPrice, `admin_setprice_${prodId}`).row()
      .text(t.changeVipPrice, `admin_setvipprice_${prodId}`).row()
      .text(t.changeDwkandarPrice, `admin_setdwkprice_${prodId}`).row()
      .text(t.changeJama3atPrice, `admin_setjama3at_${prodId}`).row()
      .text(t.back, backTarget);
    await ctx.editMessageText(
      `${prod.title}\n\n💰 Standard: ${prod.price.toLocaleString()} IQD\n👑 VIP: ${prod.vipPrice != null ? prod.vipPrice.toLocaleString() + " IQD" : "N/A"}\n🏪 Dwkandar: ${prod.dwkandarPrice != null ? prod.dwkandarPrice.toLocaleString() + " IQD" : "N/A"}\n👥 Jama3at: ${prod.jama3atPrice != null ? prod.jama3atPrice.toLocaleString() + " IQD" : "N/A"}`,
      { reply_markup: kb }
    );
  } else if (data.startsWith("admin_setprice_")) {
    const prodId = parseInt(data.replace("admin_setprice_", ""));
    adminState.set(ctx.from!.id, { action: "change_price", data: { productId: prodId } });
    const kb = new InlineKeyboard().text(t.cancel, "admin_cancel");
    await ctx.editMessageText(t.enterNewPrice, { reply_markup: kb });
  } else if (data.startsWith("admin_setvipprice_")) {
    const prodId = parseInt(data.replace("admin_setvipprice_", ""));
    adminState.set(ctx.from!.id, { action: "change_vip_price", data: { productId: prodId } });
    const kb = new InlineKeyboard().text(t.cancel, "admin_cancel");
    await ctx.editMessageText(t.enterNewVipPrice, { reply_markup: kb });
  } else if (data.startsWith("admin_setjama3at_")) {
    const prodId = parseInt(data.replace("admin_setjama3at_", ""));
    adminState.set(ctx.from!.id, { action: "change_jama3at_price", data: { productId: prodId } });
    const kb = new InlineKeyboard().text(t.cancel, "admin_cancel");
    await ctx.editMessageText(t.enterNewJama3atPrice, { reply_markup: kb });
  } else if (data.startsWith("admin_setdwkprice_")) {
    const prodId = parseInt(data.replace("admin_setdwkprice_", ""));
    adminState.set(ctx.from!.id, { action: "change_dwkandar_price", data: { productId: prodId } });
    const kb = new InlineKeyboard().text(t.cancel, "admin_cancel");
    await ctx.editMessageText(t.enterNewDwkandarPrice, { reply_markup: kb });
  } else if (data === "admin_del_cat") {
    const categories = await prisma.category.findMany({
      where: { parentId: null },
      orderBy: { name: "asc" },
    });
    if (categories.length === 0) {
      const kb = new InlineKeyboard().text(t.back, "back_admin");
      await ctx.editMessageText(t.noCategories, { reply_markup: kb });
      return;
    }
    const kb = new InlineKeyboard();
    for (const cat of categories) {
      kb.text(`🗑️ ${cat.name}`, `admin_delcatcat_${cat.id}`).row();
    }
    kb.text(t.back, "back_admin");
    await ctx.editMessageText(t.selectCategoryToDelete, { reply_markup: kb });
  } else if (data.startsWith("admin_delcatcat_")) {
    const catId = parseInt(data.replace("admin_delcatcat_", ""));
    const category = await prisma.category.findUnique({
      where: { id: catId },
      include: { children: { orderBy: { name: "asc" } } },
    });
    if (!category) return;

    if (category.children.length > 0) {
      const kb = new InlineKeyboard();
      for (const sub of category.children) {
        kb.text(`🗑️ ${sub.name}`, `admin_delcatcat_${sub.id}`).row();
      }
      const backTarget = category.parentId ? `admin_delcatcat_${category.parentId}` : "admin_del_cat";
      kb.text(t.back, backTarget);
      await ctx.editMessageText(t.selectCategoryToDelete, { reply_markup: kb });
      return;
    }

    // Leaf category — delete it directly
    const products = await prisma.product.findMany({
      where: { categoryId: catId },
      include: { stockItems: { where: { sold: false }, orderBy: { createdAt: "asc" } } },
    });
    for (const prod of products) {
      if (prod.stockItems.length > 0) {
        try {
          await sendReturnedStockFile(
            ctx,
            ctx.from!.id,
            prod.title,
            prod.stockItems,
            `📦 Stock from "${prod.title}" (${prod.stockItems.length} item(s))`
          );
        } catch (err) {
          console.error("Failed to send category stock backup file:", err);
          await ctx.api.sendMessage(ctx.from!.id, `❌ Failed to send backup .txt file — category "${category.name}" was NOT deleted.`);
          return;
        }
      }
    }
    await prisma.category.delete({ where: { id: catId } });
    for (const prod of products) {
      if (prod.stockItems.length > 0) {
        await sendReturnedStockMessages(
          ctx,
          ctx.from!.id,
          `📦 ${prod.title} (${prod.stockItems.length}):`,
          prod.stockItems
        );
      }
    }
    await ctx.api.sendMessage(ctx.from!.id, `✅ "${category.name}" deleted!`);
  } else if (data === "admin_del_subcat") {
    const categories = await prisma.category.findMany({
      where: { parentId: null },
      include: { children: true },
      orderBy: { name: "asc" },
    });
    const catsWithSubs = categories.filter(c => c.children.length > 0);
    if (catsWithSubs.length === 0) {
      const kb = new InlineKeyboard().text(t.back, "back_admin");
      await ctx.editMessageText("No sub-categories found.", { reply_markup: kb });
      return;
    }
    const kb = new InlineKeyboard();
    for (const cat of catsWithSubs) {
      kb.text(cat.name, `admin_delsubcat_parent_${cat.id}`).row();
    }
    kb.text(t.back, "back_admin");
    await ctx.editMessageText("Select parent category:", { reply_markup: kb });
  } else if (data.startsWith("admin_delsubcat_parent_")) {
    const parentId = parseInt(data.replace("admin_delsubcat_parent_", ""));
    const subs = await prisma.category.findMany({
      where: { parentId },
      orderBy: { name: "asc" },
    });
    if (subs.length === 0) {
      const kb = new InlineKeyboard().text(t.back, "admin_del_subcat");
      await ctx.editMessageText("No sub-categories in this category.", { reply_markup: kb });
      return;
    }
    const kb = new InlineKeyboard();
    for (const sub of subs) {
      kb.text(`🗑️ ${sub.name}`, `admin_delsubcat_${sub.id}`).row();
    }
    kb.text(t.back, "admin_del_subcat");
    await ctx.editMessageText("Select sub-category to delete:", { reply_markup: kb });
  } else if (data.startsWith("admin_delsubcat_") && !data.startsWith("admin_delsubcat_parent_")) {
    const subId = parseInt(data.replace("admin_delsubcat_", ""));
    const subcat = await prisma.category.findUnique({
      where: { id: subId },
      include: { products: { include: { stockItems: { where: { sold: false }, orderBy: { createdAt: "asc" } } } } },
    });
    if (!subcat) return;
    for (const prod of subcat.products) {
      if (prod.stockItems.length > 0) {
        try {
          await sendReturnedStockFile(
            ctx,
            ctx.from!.id,
            prod.title,
            prod.stockItems,
            `📦 Stock from "${prod.title}" (${prod.stockItems.length} item(s))`
          );
        } catch (err) {
          console.error("Failed to send subcat stock backup file:", err);
          await ctx.api.sendMessage(ctx.from!.id, `❌ Failed to send backup .txt file — sub-category "${subcat.name}" was NOT deleted.`);
          return;
        }
      }
    }
    await prisma.category.delete({ where: { id: subId } });
    for (const prod of subcat.products) {
      if (prod.stockItems.length > 0) {
        await sendReturnedStockMessages(
          ctx,
          ctx.from!.id,
          `📦 ${prod.title} (${prod.stockItems.length}):`,
          prod.stockItems
        );
      }
    }
    await ctx.api.sendMessage(ctx.from!.id, `✅ Sub-category "${subcat.name}" deleted!`);
  } else if (data === "admin_del_prod") {
    const categories = await prisma.category.findMany({
      where: { parentId: null },
      orderBy: { name: "asc" },
    });
    if (categories.length === 0) {
      const kb = new InlineKeyboard().text(t.back, "back_admin");
      await ctx.editMessageText(t.noCategories, { reply_markup: kb });
      return;
    }
    const kb = new InlineKeyboard();
    for (const cat of categories) {
      kb.text(`🗑️ ${cat.name}`, `admin_delprodcat_${cat.id}`).row();
    }
    kb.text(t.back, "back_admin");
    await ctx.editMessageText(t.selectCategory, { reply_markup: kb });
  } else if (data.startsWith("admin_delprodcat_")) {
    const catId = parseInt(data.replace("admin_delprodcat_", ""));
    const category = await prisma.category.findUnique({
      where: { id: catId },
      include: { children: { orderBy: { name: "asc" } } },
    });
    if (!category) return;

    if (category.children.length > 0) {
      const kb = new InlineKeyboard();
      for (const sub of category.children) {
        kb.text(`🗑️ ${sub.name}`, `admin_delprodcat_${sub.id}`).row();
      }
      const backTarget = category.parentId ? `admin_delprodcat_${category.parentId}` : "admin_del_prod";
      kb.text(t.back, backTarget);
      await ctx.editMessageText(t.selectCategory, { reply_markup: kb });
      return;
    }

    const products = await prisma.product.findMany({
      where: { categoryId: catId },
      orderBy: { price: "asc" },
    });
    if (products.length === 0) {
      const backTarget = category.parentId ? `admin_delprodcat_${category.parentId}` : "admin_del_prod";
      const kb = new InlineKeyboard().text(t.back, backTarget);
      await ctx.editMessageText(t.noProducts, { reply_markup: kb });
      return;
    }
    const kb = new InlineKeyboard();
    for (const prod of products) {
      kb.text(`🗑️ ${prod.title}`, `admin_delprod_${prod.id}`).row();
    }
    const backTarget = category.parentId ? `admin_delprodcat_${category.parentId}` : "admin_del_prod";
    kb.text(t.back, backTarget);
    await ctx.editMessageText(t.selectProductToDelete, { reply_markup: kb });
  } else if (data.startsWith("admin_delprod_")) {
    const prodId = parseInt(data.replace("admin_delprod_", ""));
    const prod = await prisma.product.findUnique({ where: { id: prodId } });
    const items = await prisma.stockItem.findMany({
      where: { productId: prodId, sold: false },
      orderBy: { createdAt: "asc" },
    });
    const title = prod?.title || "?";
    if (items.length > 0) {
      try {
        await sendReturnedStockFile(
          ctx,
          ctx.from!.id,
          title,
          items,
          `📦 Deleted product "${title}" (${items.length} unsold item(s))`
        );
      } catch (err) {
        console.error("Failed to send product stock backup file:", err);
        await ctx.api.sendMessage(ctx.from!.id, `❌ Failed to send backup .txt file — product "${title}" was NOT deleted.`);
        return;
      }
    }
    await prisma.product.delete({ where: { id: prodId } });
    if (items.length > 0) {
      await sendReturnedStockMessages(
        ctx,
        ctx.from!.id,
        `✅ "${title}" deleted!\n\n📦 Stock returned (${items.length}):`,
        items
      );
    } else {
      await ctx.api.sendMessage(ctx.from!.id, `✅ "${title}" deleted!`);
    }
  } else if (data === "admin_delivery_auto" || data === "admin_delivery_manual" || data === "admin_delivery_personal") {
    const st = adminState.get(ctx.from!.id);
    if (!st || st.action !== "add_product_delivery") return;
    const isPersonal = data === "admin_delivery_personal";
    const autoDeliver = data === "admin_delivery_auto";
    await prisma.product.create({
      data: {
        title: st.data.title,
        description: st.data.description,
        price: st.data.price,
        vipPrice: st.data.vipPrice,
        dwkandarPrice: st.data.dwkandarPrice,
        jama3atPrice: st.data.jama3atPrice,
        categoryId: st.data.categoryId,
        autoDeliver: isPersonal ? false : autoDeliver,
        personalAccount: isPersonal,
      },
    });
    clearAdminState(ctx.from!.id);
    await ctx.api.sendMessage(ctx.from!.id, t.productAdded);
  } else if (data === "admin_pending") {
    const orders = await prisma.order.findMany({
      where: { delivered: false, product: { autoDeliver: false } },
      include: { user: true, product: { include: { category: true } } },
      orderBy: { createdAt: "desc" },
    });
    if (orders.length === 0) {
      const kb = new InlineKeyboard().text(t.back, "back_admin");
      await ctx.editMessageText(t.noPendingOrders, { reply_markup: kb });
      return;
    }
    const kb = new InlineKeyboard();
    for (const order of orders) {
      kb.text(
        `#${order.id} ${order.user.firstName || "?"} - ${order.product.title}`,
        `admin_deliver_${order.id}`
      ).row();
    }
    kb.text(t.back, "back_admin");
    await ctx.editMessageText(t.pendingOrders, { reply_markup: kb });
  } else if (data.startsWith("admin_deliver_")) {
    const orderId = parseInt(data.replace("admin_deliver_", ""));
    const order = await prisma.order.findUnique({
      where: { id: orderId },
      include: { user: true, product: { include: { category: { include: { parent: true } } } } },
    });
    if (!order) {
      await ctx.editMessageText("❌ Order not found.");
      return;
    }
    adminState.set(ctx.from!.id, { action: "deliver_order", data: { orderId } });
    const kb = new InlineKeyboard().text(t.cancel, "admin_cancel");
    const buyerLabel = `${order.user.firstName || "?"}${order.user.username ? ` (@${order.user.username})` : ""}`;
    const catName = order.product.category.parent
      ? `${order.product.category.parent.name} > ${order.product.category.name}`
      : order.product.category.name;
    await ctx.editMessageText(
      `📋 Order #${order.id}\n👤 ${buyerLabel}\n📦 ${catName} > ${order.product.title}\n\n${t.enterDeliveryContent}`,
      { reply_markup: kb }
    );
  } else if (data === "admin_search") {
    adminState.set(ctx.from!.id, { action: "search_stock" });
    const kb = new InlineKeyboard().text(t.cancel, "admin_cancel");
    await ctx.editMessageText(t.enterSearchQuery, { reply_markup: kb });
  } else if (data === "admin_users") {
    const kb = new InlineKeyboard()
      .text("📋 Standard", "admin_users_standard").row()
      .text("👑 VIP", "admin_users_vip").row()
      .text("🏪 Dwkandar", "admin_users_dwkandar").row()
      .text("👥 Jama3at", "admin_users_jama3at").row()
      .text("👥 All Users", "admin_users_all").row()
      .text("💰 Debt", "admin_users_debt").row()
      .text(t.back, "back_admin");
    await ctx.editMessageText("Select role to view users:", { reply_markup: kb });
  } else if (data.startsWith("admin_users_")) {
    const role = data.replace("admin_users_", "");
    lastUsersList.set(ctx.from!.id, data);
    const isDebtView = role === "debt";
    const where: any = isDebtView ? { debt: { gt: 0 } } : { approved: true };
    if (!isDebtView && role !== "all") where.role = role;
    const users = await prisma.user.findMany({
      where,
      include: { _count: { select: { orders: true } } },
      orderBy: isDebtView ? { debt: "desc" } : { createdAt: "desc" },
    });
    if (users.length === 0) {
      const kb = new InlineKeyboard().text(t.back, "admin_users");
      await ctx.editMessageText(isDebtView ? "✅ No users have debt." : t.noUsers, { reply_markup: kb });
      return;
    }
    const kb = new InlineKeyboard();
    for (const user of users) {
      const prefix = isDebtView && !user.approved ? "🚫 " : "";
      const label = `${prefix}${user.firstName || "?"} - ${user.debt.toLocaleString()} IQD (${user._count.orders})`;
      kb.text(label, `admin_user_${user.id}`).row();
    }
    kb.text(t.back, "admin_users");
    if (isDebtView) {
      const totalDebt = users.reduce((sum, u) => sum + u.debt, 0);
      await ctx.editMessageText(
        `💰 Users with Debt (${users.length})\nTotal Debt: ${totalDebt.toLocaleString()} IQD`,
        { reply_markup: kb }
      );
      return;
    }
    const roleLabel = role === "all" ? "All" : role === "vip" ? "VIP" : role === "dwkandar" ? "Dwkandar" : role === "jama3at" ? "Jama3at" : "Standard";
    await ctx.editMessageText(`👥 ${roleLabel} Users:`, { reply_markup: kb });
  } else if (data.startsWith("admin_user_")) {
    const userId = parseInt(data.replace("admin_user_", ""));
    const user = await prisma.user.findUnique({
      where: { id: userId },
      include: { orders: { where: { paid: false }, include: { product: true } } },
    });
    if (!user) return;
    const summary = buildPurchaseSummary(user.orders);
    const text = t.userDetail(
      user.firstName || "?",
      user.username,
      user.debt,
      user.orders.length,
      user.debtLimit,
      user.role,
      summary
    );
    const kb = new InlineKeyboard()
      .text(t.setRole, `admin_role_${user.id}`).row()
      .text(t.clearDebt, `admin_cleardebt_${user.id}`).row()
      .text(t.addDebt, `admin_adddebt_${user.id}`).row()
      .text(t.setDebtLimit, `admin_setlimit_${user.id}`).row()
      .text("📄 Purchase History", `admin_history_${user.id}`).row()
      .text(t.revokeAccess, `admin_revoke_${user.id}`).row()
      .text(t.back, lastUsersList.get(ctx.from!.id) || "admin_users");
    await ctx.editMessageText(text, { reply_markup: kb });
  } else if (data.startsWith("admin_role_")) {
    const userId = parseInt(data.replace("admin_role_", ""));
    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (!user) return;
    const roleLabel = user.role === "vip" ? "👑 VIP" : user.role === "dwkandar" ? "🏪 Dwkandar" : user.role === "jama3at" ? "👥 Jama3at" : "📋 Standard";
    const kb = new InlineKeyboard()
      .text(t.roleStandard, `admin_setrole_${userId}_standard`)
      .text(t.roleVip, `admin_setrole_${userId}_vip`)
      .text(t.roleDwkandar, `admin_setrole_${userId}_dwkandar`)
      .text(t.roleJama3at, `admin_setrole_${userId}_jama3at`).row()
      .text(t.back, `admin_user_${userId}`);
    await ctx.editMessageText(`Current role: ${roleLabel}\n\nSelect a role:`, { reply_markup: kb });
  } else if (data.startsWith("admin_setrole_")) {
    const parts = data.replace("admin_setrole_", "").split("_");
    const userId = parseInt(parts[0]);
    const newRole = parts[1];
    const user = await prisma.user.update({
      where: { id: userId },
      data: { role: newRole },
    });
    const roleKb = new InlineKeyboard().text(t.back, `admin_user_${userId}`);
    await ctx.editMessageText(t.roleChanged(newRole), { reply_markup: roleKb });
    try { await ctx.api.sendMessage(Number(user.telegramId), t.roleChangedNotify(newRole)); } catch {}
  } else if (data.startsWith("admin_cleardebt_")) {
    const userId = parseInt(data.replace("admin_cleardebt_", ""));
    const kb = new InlineKeyboard()
      .text("🧹 Clear All", `admin_clearall_${userId}`).row()
      .text("💰 Custom Amount", `admin_partialdebt_${userId}`).row()
      .text(t.back, `admin_user_${userId}`);
    await ctx.editMessageText("How much debt to clear?", { reply_markup: kb });
  } else if (data.startsWith("admin_clearall_")) {
    const userId = parseInt(data.replace("admin_clearall_", ""));
    const oldUser = await prisma.user.findUnique({ where: { id: userId } });
    if (!oldUser) return;
    const clearedAmount = oldUser.debt;
    const user = await prisma.user.update({ where: { id: userId }, data: { debt: 0 } });
    await prisma.order.updateMany({ where: { userId, paid: false }, data: { paid: true } });
    await ctx.api.sendMessage(ctx.from!.id, t.debtClearedAmount(oldUser.firstName || "?", clearedAmount));
    try { await ctx.api.sendMessage(Number(user.telegramId), t.debtClearedNotifyAmount(clearedAmount, 0)); } catch {}
  } else if (data.startsWith("admin_partialdebt_")) {
    const userId = parseInt(data.replace("admin_partialdebt_", ""));
    adminState.set(ctx.from!.id, { action: "partial_debt", data: { userId } });
    const kb = new InlineKeyboard().text(t.cancel, `admin_cleardebt_${userId}`);
    await ctx.editMessageText("Enter the amount to deduct (number in IQD):", { reply_markup: kb });
  } else if (data.startsWith("admin_adddebt_")) {
    const userId = parseInt(data.replace("admin_adddebt_", ""));
    adminState.set(ctx.from!.id, { action: "add_debt", data: { userId } });
    const kb = new InlineKeyboard().text(t.cancel, `admin_user_${userId}`);
    await ctx.editMessageText(t.enterDebtAmount, { reply_markup: kb });
  } else if (data.startsWith("admin_setlimit_")) {
    const userId = parseInt(data.replace("admin_setlimit_", ""));
    adminState.set(ctx.from!.id, { action: "set_debt_limit", data: { userId } });
    const kb = new InlineKeyboard().text(t.cancel, `admin_user_${userId}`);
    await ctx.editMessageText(t.enterDebtLimit, { reply_markup: kb });
  } else if (data.startsWith("admin_history_")) {
    const userId = parseInt(data.replace("admin_history_", ""));
    const kb = new InlineKeyboard()
      .text("💰 Current Debt", `admin_histdebt_${userId}`).row()
      .text("📋 Lifetime", `admin_histall_${userId}`).row()
      .text(t.back, `admin_user_${userId}`);
    await ctx.editMessageText("Select purchase history range:", { reply_markup: kb });
  } else if (data.startsWith("admin_histdebt_") || data.startsWith("admin_histall_")) {
    const isDebt = data.startsWith("admin_histdebt_");
    const userId = parseInt(data.replace(/^admin_hist(debt|all)_/, ""));
    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (!user) return;

    const orders = await prisma.order.findMany({
      where: { userId },
      include: { product: { include: { category: true } }, stockItems: true },
      orderBy: { createdAt: "desc" },
    });

    let selectedOrders = orders;
    if (isDebt) {
      selectedOrders = orders.filter(o => !o.paid);
    }

    const label = isDebt ? "Current Debt" : "Lifetime";
    let txt = `Purchase History - ${user.firstName || "?"}${user.username ? ` (@${user.username})` : ""}\n`;
    txt += `Range: ${label}\n`;
    txt += `Generated: ${new Date().toISOString().split("T")[0]}\n`;
    txt += `Current Debt: ${user.debt.toLocaleString()} IQD\n`;
    txt += `---------------------------\n\n`;

    if (selectedOrders.length === 0) {
      txt += "No orders found.\n";
    } else {
      let totalSpent = 0;
      for (let i = 0; i < selectedOrders.length; i++) {
        const o = selectedOrders[i];
        const price = (user.role === "jama3at" && o.product.jama3atPrice != null) ? o.product.jama3atPrice : (user.role === "dwkandar" && o.product.dwkandarPrice != null) ? o.product.dwkandarPrice : (user.role === "vip" && o.product.vipPrice != null) ? o.product.vipPrice : o.product.price;
        totalSpent += price;
        txt += `#${i + 1} | ${o.createdAt.toLocaleString("en-US")}\n`;
        txt += `   Product: ${o.product.category.name} > ${o.product.title}\n`;
        txt += `   Price: ${price.toLocaleString()} IQD\n`;
        txt += `   Status: ${o.delivered ? "Delivered" : "Pending"}\n`;
        txt += `   Paid: ${o.paid ? "Yes" : "No"}\n`;
        const stock = o.stockItems.find(s => s.orderId === o.id);
        if (stock) {
          txt += `   Content: ${stock.content}\n`;
        }
        txt += `\n`;
      }
      txt += `---------------------------\n`;
      txt += `Total Orders: ${selectedOrders.length}\n`;
      txt += `Total Spent: ${totalSpent.toLocaleString()} IQD\n`;
    }

    const filePath = path.resolve(__dirname, `../../history-${user.id}-${Date.now()}.txt`);
    fs.writeFileSync(filePath, "﻿" + txt, "utf8");
    await ctx.api.sendDocument(ctx.from!.id, new InputFile(filePath, `history-${user.firstName || "user"}-${label.replace(" ", "-")}.txt`));
    fs.unlinkSync(filePath);
    const kb = new InlineKeyboard().text(t.back, `admin_user_${userId}`);
    await ctx.editMessageText(`📄 Purchase history (${label}) sent as file.`, { reply_markup: kb });
  } else if (data.startsWith("admin_revoke_")) {
    const userId = parseInt(data.replace("admin_revoke_", ""));
    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (!user) return;
    const kb = new InlineKeyboard()
      .text(t.revokeYes, `admin_revokeyes_${userId}`).row()
      .text(t.back, `admin_user_${userId}`);
    await ctx.editMessageText(t.revokeConfirm(user.firstName || "?"), { reply_markup: kb });
  } else if (data.startsWith("admin_revokeyes_")) {
    const userId = parseInt(data.replace("admin_revokeyes_", ""));
    const user = await prisma.user.update({
      where: { id: userId },
      data: { approved: false },
    });
    const kb = new InlineKeyboard().text(t.back, "admin_users");
    await ctx.editMessageText(t.accessRevoked, { reply_markup: kb });
    try { await ctx.api.sendMessage(Number(user.telegramId), t.accessRevokedNotify); } catch {}
  } else if (data === "admin_inventory") {
    const products = await prisma.product.findMany({
      include: {
        category: true,
        stockItems: true,
      },
      orderBy: { price: "asc" },
    });
    if (products.length === 0) {
      const kb = new InlineKeyboard().text(t.back, "back_admin");
      await ctx.editMessageText(t.noProducts, { reply_markup: kb });
      return;
    }
    let text = "📋 Inventory:\n\n";
    for (const prod of products) {
      const available = prod.stockItems.filter((s) => !s.sold).length;
      const sold = prod.stockItems.filter((s) => s.sold).length;
      text += `📂 ${prod.category.name} > 📦 ${prod.title}\n`;
      text += `   🟢 Available: ${available} | 🔴 Sold: ${sold}\n\n`;
    }
    const kb = new InlineKeyboard().text(t.back, "back_admin");
    await ctx.editMessageText(text, { reply_markup: kb });
  } else if (data === "admin_stats") {
    const [users, products, orders, stock] = await Promise.all([
      prisma.user.count(),
      prisma.product.count(),
      prisma.order.count(),
      prisma.stockItem.count({ where: { sold: false } }),
    ]);
    const statsKb = new InlineKeyboard().text(t.back, "back_admin");
    await ctx.editMessageText(t.statsMessage(users, products, orders, stock), { reply_markup: statsKb });
  } else if (data === "admin_sales_report") {
    const kb = new InlineKeyboard()
      .text("📊 Daily (24h)", "admin_report_daily").row()
      .text("📊 Monthly (30 Days)", "admin_report_monthly").row()
      .text(t.back, "back_admin");
    await ctx.editMessageText("Select report period:", { reply_markup: kb });
  } else if (data === "admin_report_daily" || data === "admin_report_monthly") {
    const isDaily = data === "admin_report_daily";
    const periodMs = isDaily ? 24 * 60 * 60 * 1000 : 30 * 24 * 60 * 60 * 1000;
    const label = isDaily ? "Daily Sales Report" : "Monthly Sales Report (30 Days)";
    const since = new Date(Date.now() - periodMs);

    const orders = await prisma.order.findMany({
      where: { createdAt: { gte: since } },
      include: {
        product: { include: { category: true } },
        user: true,
      },
    });

    if (orders.length === 0) {
      const kb = new InlineKeyboard().text(t.back, "admin_sales_report");
      await ctx.editMessageText(`📊 ${label}\n━━━━━━━━━━━━━━━\n\nNo sales in this period.`, { reply_markup: kb });
      return;
    }

    const productCounts = new Map<string, { count: number; revenue: number }>();
    const buyerSpending = new Map<number, { name: string; spent: number }>();
    let totalRevenue = 0;

    for (const order of orders) {
      const price = (order.user.role === "jama3at" && order.product.jama3atPrice != null)
        ? order.product.jama3atPrice
        : (order.user.role === "dwkandar" && order.product.dwkandarPrice != null)
        ? order.product.dwkandarPrice
        : (order.user.role === "vip" && order.product.vipPrice != null)
        ? order.product.vipPrice
        : order.product.price;

      const key = `${order.product.category.name} > ${order.product.title}`;
      const existing = productCounts.get(key) || { count: 0, revenue: 0 };
      productCounts.set(key, { count: existing.count + 1, revenue: existing.revenue + price });

      const buyer = buyerSpending.get(order.userId) || { name: order.user.firstName || "?", spent: 0 };
      buyerSpending.set(order.userId, { name: buyer.name, spent: buyer.spent + price });

      totalRevenue += price;
    }

    let msg = `📊 ${label}\n━━━━━━━━━━━━━━━\n\n`;
    msg += `🛒 Total Orders: ${orders.length}\n`;
    msg += `💰 Total Revenue: ${totalRevenue.toLocaleString()} IQD\n\n`;
    msg += "📦 Products Sold:\n─────────────────────\n";

    const sorted = Array.from(productCounts.entries()).sort((a, b) => b[1].count - a[1].count);
    for (const [name, d] of sorted) {
      msg += `${d.count}x ${name} — ${d.revenue.toLocaleString()} IQD\n`;
    }

    let topBuyer = { name: "", spent: 0 };
    for (const [, d] of buyerSpending) {
      if (d.spent > topBuyer.spent) topBuyer = d;
    }
    msg += `\n🏆 Top Buyer: ${topBuyer.name} — ${topBuyer.spent.toLocaleString()} IQD`;

    await ctx.api.sendMessage(ctx.from!.id, msg);
  } else if (data === "admin_export_db") {
    await ctx.editMessageText(t.exportDbSending);
    try {
      const [users, categories, products, stockItems, orders] = await Promise.all([
        prisma.user.findMany(),
        prisma.category.findMany(),
        prisma.product.findMany(),
        prisma.stockItem.findMany(),
        prisma.order.findMany(),
      ]);
      const backup = JSON.stringify({ users, categories, products, stockItems, orders }, (_, v) =>
        typeof v === "bigint" ? v.toString() : v, 2);
      const date = new Date().toISOString().replace(/[:.]/g, "-");
      const backupPath = path.resolve(__dirname, `../../backup-${date}.json`);
      fs.writeFileSync(backupPath, backup);
      await ctx.api.sendDocument(ctx.from!.id, new InputFile(backupPath, `backup-${date}.json`));
      fs.unlinkSync(backupPath);
    } catch (err) {
      console.error("Export failed:", err);
    }
  } else if (data === "admin_restore_db") {
    adminState.set(ctx.from!.id, { action: "restore_db" });
    const kb = new InlineKeyboard().text(t.cancel, "admin_cancel");
    await ctx.editMessageText(t.restoreDbPrompt, { reply_markup: kb });
  } else if (data === "admin_broadcast") {
    const kb = new InlineKeyboard()
      .text("📢 All Users", "admin_bcast_all").row()
      .text("📋 Standard Only", "admin_bcast_standard").row()
      .text("👑 VIP Only", "admin_bcast_vip").row()
      .text("🏪 Dwkandar Only", "admin_bcast_dwkandar").row()
      .text("👥 Jama3at Only", "admin_bcast_jama3at").row()
      .text(t.back, "back_admin");
    await ctx.editMessageText("Select broadcast audience:", { reply_markup: kb });
  } else if (data === "admin_bcast_all" || data === "admin_bcast_standard" || data === "admin_bcast_vip" || data === "admin_bcast_dwkandar" || data === "admin_bcast_jama3at") {
    const audience = data.replace("admin_bcast_", "");
    adminState.set(ctx.from!.id, { action: "broadcast", data: { audience } });
    const label = audience === "all" ? "all users" : audience === "vip" ? "VIP users" : audience === "dwkandar" ? "Dwkandar users" : audience === "jama3at" ? "Jama3at users" : "Standard users";
    const kb = new InlineKeyboard().text(t.cancel, "admin_cancel");
    await ctx.editMessageText(`Enter the message to broadcast to ${label}:`, { reply_markup: kb });
  }
}

export async function handleAdminMessage(ctx: Context) {
  if (!ctx.from || !ctx.message?.text) return;

  const state = adminState.get(ctx.from.id);
  if (!state) return false;

  const text = ctx.message.text;

  if (text === t.cancel) {
    clearAdminState(ctx.from.id);
    await ctx.reply(t.cancelled);
    return true;
  }

  switch (state.action) {
    case "add_category": {
      await prisma.category.create({ data: { name: text } });
      clearAdminState(ctx.from.id);
      await ctx.reply(t.categoryAdded);
      return true;
    }
    case "add_subcategory": {
      await prisma.category.create({ data: { name: text, parentId: state.data.parentId } });
      clearAdminState(ctx.from.id);
      await ctx.reply(`✅ Sub-category "${text}" added!`);
      return true;
    }
    case "add_product_title": {
      adminState.set(ctx.from.id, {
        action: "add_product_desc",
        data: { ...state.data, title: text },
      });
      await ctx.reply(t.enterProductDescription);
      return true;
    }
    case "add_product_desc": {
      adminState.set(ctx.from.id, {
        action: "add_product_price",
        data: { ...state.data, description: text },
      });
      await ctx.reply(t.enterProductPrice);
      return true;
    }
    case "add_product_price": {
      const price = parseFloat(text);
      if (isNaN(price) || price <= 0) {
        await ctx.reply(t.invalidPrice);
        return true;
      }
      adminState.set(ctx.from.id, {
        action: "add_product_vip_price",
        data: { ...state.data, price },
      });
      await ctx.reply(t.enterVipPrice);
      return true;
    }
    case "add_product_vip_price": {
      const vipPrice = parseFloat(text);
      if (isNaN(vipPrice) || vipPrice < 0) {
        await ctx.reply(t.invalidPrice);
        return true;
      }
      adminState.set(ctx.from.id, {
        action: "add_product_dwkandar_price",
        data: { ...state.data, vipPrice: vipPrice > 0 ? vipPrice : null },
      });
      await ctx.reply(t.enterDwkandarPrice);
      return true;
    }
    case "add_product_dwkandar_price": {
      const dwkandarPrice = parseFloat(text);
      if (isNaN(dwkandarPrice) || dwkandarPrice < 0) {
        await ctx.reply(t.invalidPrice);
        return true;
      }
      adminState.set(ctx.from.id, {
        action: "add_product_jama3at_price",
        data: { ...state.data, dwkandarPrice: dwkandarPrice > 0 ? dwkandarPrice : null },
      });
      await ctx.reply(t.enterJama3atPrice);
      return true;
    }
    case "add_product_jama3at_price": {
      const jama3atPrice = parseFloat(text);
      if (isNaN(jama3atPrice) || jama3atPrice < 0) {
        await ctx.reply(t.invalidPrice);
        return true;
      }
      adminState.set(ctx.from.id, {
        action: "add_product_delivery",
        data: { ...state.data, jama3atPrice: jama3atPrice > 0 ? jama3atPrice : null },
      });
      const kb = new InlineKeyboard()
        .text(t.autoDelivery, "admin_delivery_auto")
        .text(t.manualDelivery, "admin_delivery_manual").row()
        .text("👤 Personal Account", "admin_delivery_personal");
      await ctx.reply(t.selectDeliveryType, { reply_markup: kb });
      return true;
    }
    case "add_stock": {
      let items: string[];
      if (text.includes("------")) {
        items = text
          .split(/-{6,}/)
          .map((block: string) => block.trim())
          .filter((block: string) => block.length > 0);
      } else {
        items = text
          .split("\n")
          .map((line: string) => line.trim())
          .filter((line: string) => line.length > 0);
      }
      const product = await prisma.product.findUnique({ where: { id: state.data.productId } });
      if (!product) return true;
      adminState.set(ctx.from.id, { action: "confirm_stock", data: { productId: state.data.productId, items } });
      const kb = new InlineKeyboard()
        .text("✅ Yes, Add", "admin_confirmstock")
        .text(t.cancel, "admin_cancel");
      await ctx.reply(t.confirmStockAdd(items.length, product.title), { reply_markup: kb });
      return true;
    }
    case "broadcast": {
      const audience = state.data?.audience || "all";
      const label = audience === "all" ? "all users" : audience === "vip" ? "VIP users" : audience === "dwkandar" ? "Dwkandar users" : audience === "jama3at" ? "Jama3at users" : "Standard users";
      adminState.set(ctx.from.id, { action: "confirm_broadcast", data: { audience, message: text } });
      const kb = new InlineKeyboard()
        .text("✅ Yes, Send", "admin_confirmbcast")
        .text(t.cancel, "admin_cancel");
      await ctx.reply(`📢 Send this message to ${label}?\n\n"${text}"`, { reply_markup: kb });
      return true;
    }
    case "deliver_order": {
      const order = await prisma.order.findUnique({
        where: { id: state.data.orderId },
        include: { user: true, product: { include: { category: { include: { parent: true } } } } },
      });
      if (!order) {
        clearAdminState(ctx.from.id);
        await ctx.reply("❌ Order not found.");
        return true;
      }
      await prisma.order.update({
        where: { id: order.id },
        data: { delivered: true },
      });
      clearAdminState(ctx.from.id);
      const catName = order.product.category.parent
        ? `${order.product.category.parent.name} > ${order.product.category.name}`
        : order.product.category.name;
      let sent = false;
      try {
        await ctx.api.sendMessage(
          Number(order.user.telegramId),
          `${t.orderDeliveredNotify(text)}\n\nپیرۆزە!\nکارەکە تەواوکرا✅`,
          { parse_mode: "HTML" }
        );
        sent = true;
      } catch {}
      await ctx.reply(
        sent
          ? t.orderDeliveredTo(order.id, order.user.firstName || "?", order.user.username, catName, order.product.title)
          : t.orderDeliverFailed(order.id, order.user.firstName || "?", order.user.username, catName, order.product.title)
      );
      return true;
    }
    case "search_stock": {
      const results = await prisma.stockItem.findMany({
        where: { content: { contains: text } },
        include: { product: { include: { category: true } } },
        take: 20,
      });
      clearAdminState(ctx.from.id);
      if (results.length === 0) {
        await ctx.reply(t.noSearchResults(text));
        return true;
      }
      let msg = t.searchResults(text, results.length) + "\n\n";
      for (const item of results) {
        const status = item.sold ? t.stockSold : t.stockAvailable;
        msg += `${status} | 📂 ${item.product.category.name} > ${item.product.title}\n`;
        msg += `📄 ${item.content}\n\n`;
      }
      await ctx.reply(msg);
      return true;
    }
    case "add_debt": {
      const amount = parseFloat(text);
      if (isNaN(amount) || amount <= 0) {
        await ctx.reply(t.invalidPrice);
        return true;
      }
      const updatedUser = await prisma.user.update({
        where: { id: state.data.userId },
        data: { debt: { increment: amount } },
      });
      clearAdminState(ctx.from.id);
      await ctx.reply(t.debtAdded(updatedUser.firstName || "User", amount));
      try { await ctx.api.sendMessage(Number(updatedUser.telegramId), t.debtAddedNotify(amount, updatedUser.debt)); } catch {}
      return true;
    }
    case "partial_debt": {
      const amount = parseFloat(text);
      if (isNaN(amount) || amount <= 0) {
        await ctx.reply(t.invalidPrice);
        return true;
      }
      const oldUser = await prisma.user.findUnique({ where: { id: state.data.userId } });
      if (!oldUser) return true;
      const deductAmount = Math.min(amount, oldUser.debt);
      const user = await prisma.user.update({
        where: { id: state.data.userId },
        data: { debt: { decrement: deductAmount } },
      });
      clearAdminState(ctx.from.id);
      if (user.debt <= 0) {
        await prisma.order.updateMany({ where: { userId: state.data.userId, paid: false }, data: { paid: true } });
      }
      await ctx.reply(t.debtClearedAmount(oldUser.firstName || "?", deductAmount));
      try { await ctx.api.sendMessage(Number(user.telegramId), t.debtClearedNotifyAmount(deductAmount, user.debt)); } catch {}
      return true;
    }
    case "set_debt_limit": {
      const limit = parseFloat(text);
      if (isNaN(limit) || limit < 0) {
        await ctx.reply(t.invalidPrice);
        return true;
      }
      await prisma.user.update({
        where: { id: state.data.userId },
        data: { debtLimit: limit },
      });
      clearAdminState(ctx.from.id);
      await ctx.reply(t.debtLimitSet(limit));
      return true;
    }
    case "change_price": {
      const price = parseFloat(text);
      if (isNaN(price) || price <= 0) {
        await ctx.reply(t.invalidPrice);
        return true;
      }
      const prodId = state.data.productId;
      const prod = await prisma.product.update({
        where: { id: prodId },
        data: { price },
      });
      clearAdminState(ctx.from.id);
      const kb = new InlineKeyboard().text(t.back, `admin_priceprod_${prodId}`);
      await ctx.reply(t.priceChanged(prod.title, price), { reply_markup: kb });
      return true;
    }
    case "change_vip_price": {
      const vipPrice = parseFloat(text);
      if (isNaN(vipPrice) || vipPrice < 0) {
        await ctx.reply(t.invalidPrice);
        return true;
      }
      const prodId = state.data.productId;
      const prod = await prisma.product.update({
        where: { id: prodId },
        data: { vipPrice: vipPrice > 0 ? vipPrice : null },
      });
      clearAdminState(ctx.from.id);
      const kb = new InlineKeyboard().text(t.back, `admin_priceprod_${prodId}`);
      await ctx.reply(t.vipPriceChanged(prod.title, vipPrice), { reply_markup: kb });
      return true;
    }
    case "change_jama3at_price": {
      const j3tPrice = parseFloat(text);
      if (isNaN(j3tPrice) || j3tPrice < 0) {
        await ctx.reply(t.invalidPrice);
        return true;
      }
      const prodId = state.data.productId;
      const prod = await prisma.product.update({
        where: { id: prodId },
        data: { jama3atPrice: j3tPrice > 0 ? j3tPrice : null },
      });
      clearAdminState(ctx.from.id);
      const kb = new InlineKeyboard().text(t.back, `admin_priceprod_${prodId}`);
      await ctx.reply(t.jama3atPriceChanged(prod.title, j3tPrice), { reply_markup: kb });
      return true;
    }
    case "change_dwkandar_price": {
      const dwkPrice = parseFloat(text);
      if (isNaN(dwkPrice) || dwkPrice < 0) {
        await ctx.reply(t.invalidPrice);
        return true;
      }
      const prodId = state.data.productId;
      const prod = await prisma.product.update({
        where: { id: prodId },
        data: { dwkandarPrice: dwkPrice > 0 ? dwkPrice : null },
      });
      clearAdminState(ctx.from.id);
      const kb = new InlineKeyboard().text(t.back, `admin_priceprod_${prodId}`);
      await ctx.reply(t.dwkandarPriceChanged(prod.title, dwkPrice), { reply_markup: kb });
      return true;
    }
  }

  return false;
}

export async function handleAdminDocument(ctx: Context) {
  if (!ctx.from || !ctx.message?.document) return false;
  const state = adminState.get(ctx.from.id);
  if (!state) return false;

  const fileName = ctx.message.document.file_name || "";

  if (state.action === "add_stock" && fileName.endsWith(".txt")) {
    try {
      const file = await ctx.getFile();
      const filePath = `https://api.telegram.org/file/bot${(await import("../config")).config.botToken}/${file.file_path}`;
      const response = await fetch(filePath);
      const buffer = Buffer.from(await response.arrayBuffer());
      const text = buffer.toString("utf-8").replace(/^\uFEFF/, "");

      let items: string[];
      if (text.includes("------")) {
        items = text.split(/-{6,}/).map(b => b.trim()).filter(b => b.length > 0);
      } else {
        items = text.split("\n").map(l => l.trim()).filter(l => l.length > 0);
      }

      const product = await prisma.product.findUnique({ where: { id: state.data.productId } });
      if (!product) return true;
      adminState.set(ctx.from.id, { action: "confirm_stock", data: { productId: state.data.productId, items } });
      const kb = new InlineKeyboard()
        .text("✅ Yes, Add", "admin_confirmstock")
        .text(t.cancel, "admin_cancel");
      await ctx.reply(t.confirmStockAdd(items.length, product.title), { reply_markup: kb });
    } catch (err) {
      await ctx.reply("❌ Failed to read file.");
    }
    return true;
  }

  if (state.action !== "restore_db") return false;

  if (!fileName.endsWith(".json")) {
    await ctx.reply(t.restoreInvalidFile);
    return true;
  }

  try {
    const file = await ctx.getFile();
    const filePath = `https://api.telegram.org/file/bot${(await import("../config")).config.botToken}/${file.file_path}`;

    const response = await fetch(filePath);
    const buffer = Buffer.from(await response.arrayBuffer());
    const jsonData = JSON.parse(buffer.toString("utf-8"));

      if (jsonData.users) {
        for (const u of jsonData.users) {
          await prisma.user.upsert({
            where: { id: u.id },
            update: { telegramId: BigInt(u.telegramId), username: u.username, firstName: u.firstName, approved: u.approved, role: u.role ?? "standard", debt: u.debt ?? 0, debtLimit: u.debtLimit ?? 0 },
            create: { id: u.id, telegramId: BigInt(u.telegramId), username: u.username, firstName: u.firstName, approved: u.approved, role: u.role ?? "standard", debt: u.debt ?? 0, debtLimit: u.debtLimit ?? 0 },
          });
        }
      }
      if (jsonData.categories) {
        for (const cat of jsonData.categories) {
          await prisma.category.upsert({
            where: { id: cat.id },
            update: { name: cat.name },
            create: { id: cat.id, name: cat.name },
          });
        }
      }
      if (jsonData.products) {
        for (const prod of jsonData.products) {
          const prodData = {
            title: prod.title,
            description: prod.description,
            price: prod.price,
            vipPrice: prod.vipPrice ?? null,
            dwkandarPrice: prod.dwkandarPrice ?? null,
            jama3atPrice: prod.jama3atPrice ?? null,
            autoDeliver: prod.autoDeliver ?? true,
            enabled: prod.enabled ?? true,
            lowStockAlert: prod.lowStockAlert ?? 5,
            categoryId: prod.categoryId,
          };
          await prisma.product.upsert({
            where: { id: prod.id },
            update: prodData,
            create: { id: prod.id, ...prodData },
          });
        }
      }
      if (jsonData.stockItems) {
        for (const item of jsonData.stockItems) {
          await prisma.stockItem.upsert({
            where: { id: item.id },
            update: { content: item.content, productId: item.productId, sold: item.sold ?? false },
            create: { id: item.id, content: item.content, productId: item.productId, sold: item.sold ?? false },
          });
        }
      }
      if (jsonData.orders) {
        for (const o of jsonData.orders) {
          await prisma.order.upsert({
            where: { id: o.id },
            update: { userId: o.userId, productId: o.productId, status: o.status ?? "pending", delivered: o.delivered ?? false },
            create: { id: o.id, userId: o.userId, productId: o.productId, status: o.status ?? "pending", delivered: o.delivered ?? false },
          });
        }
      }
      clearAdminState(ctx.from.id);
      await ctx.reply(t.restoreSuccess);
  } catch (err) {
    console.error("Restore failed:", err);
    clearAdminState(ctx.from.id);
    await ctx.reply(t.restoreFailed);
  }

  return true;
}
