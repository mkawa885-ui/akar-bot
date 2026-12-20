import { Context, InlineKeyboard } from "grammy";
import { prisma } from "../db";
import { config } from "../config";
import { t } from "../texts";
import { ensureUser } from "./user";

const userState = new Map<number, { action: string; data: Record<string, any> }>();
const buyingUsers = new Set<number>();

export function getUserState(userId: number) {
  return userState.get(userId);
}

export function clearUserState(userId: number) {
  userState.delete(userId);
}

export async function handleStock(ctx: Context) {
  if (ctx.callbackQuery) await ctx.answerCallbackQuery();

  const categories = await prisma.category.findMany({
    include: {
      parent: true,
      products: {
        include: { stockItems: { where: { sold: false } } },
        orderBy: { price: "asc" },
      },
    },
    orderBy: { name: "asc" },
  });

  if (categories.length === 0 || categories.every((c) => c.products.length === 0)) {
    const kb = new InlineKeyboard().text(t.back, "back_main");
    await ctx.editMessageText(t.noProducts, { reply_markup: kb });
    return;
  }

  const user = await prisma.user.findUnique({ where: { telegramId: BigInt(ctx.from!.id) } });
  const userRole = user?.role || "standard";

  let text = "📦 ستۆک\n━━━━━━━━━━━━━━━\n";
  for (const cat of categories) {
    if (cat.products.length === 0) continue;
    const catName = cat.parent ? `${cat.parent.name} > ${cat.name}` : cat.name;
    text += `\n💳 ${catName}\n─────────────────────\n`;
    for (const prod of cat.products) {
      const stock = prod.stockItems.length;
      const displayPrice = (userRole === "jama3at" && prod.jama3atPrice != null) ? prod.jama3atPrice : (userRole === "dwkandar" && prod.dwkandarPrice != null) ? prod.dwkandarPrice : (userRole === "vip" && prod.vipPrice != null) ? prod.vipPrice : prod.price;
      text += `${prod.title} ● ${stock} دانە\n`;
      text += `▸ ${displayPrice.toLocaleString()} دینار\n`;
    }
  }

  const kb = new InlineKeyboard().text(t.back, "back_main");
  await ctx.editMessageText(text, { reply_markup: kb });
}

export async function handleShop(ctx: Context) {
  if (ctx.callbackQuery) await ctx.answerCallbackQuery();
  const categories = await prisma.category.findMany({
    where: { parentId: null },
    orderBy: { name: "asc" },
  });

  const kb = new InlineKeyboard();
  if (categories.length === 0) {
    kb.text(t.back, "back_main");
    await ctx.editMessageText(t.noCategories, { reply_markup: kb });
    return;
  }

  for (const cat of categories) {
    kb.text(cat.name, `cat_${cat.id}`).row();
  }
  kb.text(t.back, "back_main");
  await ctx.editMessageText(t.selectCategory, { reply_markup: kb });
}

export async function handleCategorySelect(ctx: Context) {
  await ctx.answerCallbackQuery();
  const catId = parseInt(ctx.callbackQuery!.data!.replace("cat_", ""));

  const category = await prisma.category.findUnique({
    where: { id: catId },
    include: { children: { orderBy: { name: "asc" } } },
  });
  if (!category) return;

  // If has sub-categories, show them
  if (category.children.length > 0) {
    const kb = new InlineKeyboard();
    for (const sub of category.children) {
      kb.text(sub.name, `cat_${sub.id}`).row();
    }
    const backTarget = category.parentId ? `cat_${category.parentId}` : "back_shop";
    kb.text(t.back, backTarget);
    await ctx.editMessageText(t.selectCategory, { reply_markup: kb });
    return;
  }

  // Otherwise show products
  const products = await prisma.product.findMany({
    where: { categoryId: catId, enabled: true },
    include: { stockItems: { where: { sold: false } } },
    orderBy: { price: "asc" },
  });

  if (products.length === 0) {
    const backTarget = category.parentId ? `cat_${category.parentId}` : "back_shop";
    const kb2 = new InlineKeyboard().text(t.back, backTarget);
    await ctx.editMessageText(t.noProducts, { reply_markup: kb2 });
    return;
  }

  const user = await prisma.user.findUnique({ where: { telegramId: BigInt(ctx.from!.id) } });
  const userRole = user?.role || "standard";

  const kb = new InlineKeyboard();
  for (const prod of products) {
    const displayPrice = (userRole === "jama3at" && prod.jama3atPrice != null) ? prod.jama3atPrice : (userRole === "dwkandar" && prod.dwkandarPrice != null) ? prod.dwkandarPrice : (userRole === "vip" && prod.vipPrice != null) ? prod.vipPrice : prod.price;
    kb.text(`${prod.title} - ${displayPrice.toLocaleString()} دینار`, `prod_${prod.id}`).row();
  }
  const backTarget = category.parentId ? `cat_${category.parentId}` : "back_shop";
  kb.text(t.back, backTarget);
  await ctx.editMessageText(t.selectProduct, { reply_markup: kb });
}

export async function handleProductSelect(ctx: Context) {
  await ctx.answerCallbackQuery();
  const prodId = parseInt(ctx.callbackQuery!.data!.replace("prod_", ""));

  const product = await prisma.product.findUnique({
    where: { id: prodId },
    include: { stockItems: { where: { sold: false } }, category: true },
  });

  if (!product) return;

  const user = await prisma.user.findUnique({ where: { telegramId: BigInt(ctx.from!.id) } });
  const userRole = user?.role || "standard";
  const stock = product.stockItems.length;
  const showStock = product.autoDeliver && !product.personalAccount;
  const text = t.productDetails(product.title, product.description, product.price, product.vipPrice, product.dwkandarPrice, product.jama3atPrice, stock, product.category.name, userRole, showStock);

  const kb = new InlineKeyboard();
  if (product.personalAccount) {
    kb.text(t.buy, `buy_${product.id}`).row();
  } else if (product.autoDeliver) {
    if (stock > 0) {
      kb.text(t.buy, `buy_${product.id}`).row();
    } else {
      kb.text(t.outOfStock, "noop").row();
    }
  } else {
    kb.text(t.buy, `buy_${product.id}`).row();
  }
  kb.text(t.back, `cat_${product.categoryId}`);
  await ctx.editMessageText(text, { reply_markup: kb });
}

export async function handleBuy(ctx: Context) {
  await ctx.answerCallbackQuery();
  await ensureUser(ctx);

  const prodId = parseInt(ctx.callbackQuery!.data!.replace("buy_", ""));

  const product = await prisma.product.findUnique({
    where: { id: prodId },
    include: { category: { include: { parent: true } } },
  });
  if (!product) return;

  if (!product.enabled) {
    const kb = new InlineKeyboard().text(t.back, "back_main");
    await ctx.editMessageText(t.productUnavailable, { reply_markup: kb });
    return;
  }

  const user = await prisma.user.findUnique({
    where: { telegramId: BigInt(ctx.from!.id) },
  });
  if (!user) return;

  const actualPrice = (user.role === "jama3at" && product.jama3atPrice != null) ? product.jama3atPrice : (user.role === "dwkandar" && product.dwkandarPrice != null) ? product.dwkandarPrice : (user.role === "vip" && product.vipPrice != null) ? product.vipPrice : product.price;

  if (user.debtLimit > 0 && (user.debt + actualPrice) > user.debtLimit) {
    const kb = new InlineKeyboard().text(t.back, "back_main");
    await ctx.editMessageText(t.debtLimitReached, { reply_markup: kb });
    return;
  }

  if (!product.personalAccount && product.autoDeliver) {
    const stockCount = await prisma.stockItem.count({
      where: { productId: prodId, sold: false },
    });
    if (stockCount === 0) {
      const kb = new InlineKeyboard().text(t.back, "back_main");
      await ctx.editMessageText(t.outOfStock, { reply_markup: kb });
      return;
    }
  }

  const categoryName = product.category.parent
    ? `${product.category.parent.name} > ${product.category.name}`
    : product.category.name;

  const kb = new InlineKeyboard()
    .text(t.confirmBuyYes, `confirm_buy_${product.id}`)
    .row()
    .text(t.confirmBuyNo, `prod_${product.id}`);

  await ctx.editMessageText(t.confirmBuy(categoryName, product.title, actualPrice), { reply_markup: kb });
}

export async function handleConfirmBuy(ctx: Context) {
  const telegramUserId = ctx.from!.id;
  if (buyingUsers.has(telegramUserId)) {
    await ctx.answerCallbackQuery();
    return;
  }

  buyingUsers.add(telegramUserId);
  try {
    await ctx.answerCallbackQuery();
    await ensureUser(ctx);

    const prodId = parseInt(ctx.callbackQuery!.data!.replace("confirm_buy_", ""));

    const product = await prisma.product.findUnique({
      where: { id: prodId },
      include: { category: { include: { parent: true } } },
    });
    if (!product) return;

    if (!product.enabled) {
      const kb = new InlineKeyboard().text(t.back, "back_main");
      await ctx.editMessageText(t.productUnavailable, { reply_markup: kb });
      return;
    }

    const user = await prisma.user.findUnique({
      where: { telegramId: BigInt(telegramUserId) },
    });
    if (!user) return;

    const actualPrice = (user.role === "jama3at" && product.jama3atPrice != null) ? product.jama3atPrice : (user.role === "dwkandar" && product.dwkandarPrice != null) ? product.dwkandarPrice : (user.role === "vip" && product.vipPrice != null) ? product.vipPrice : product.price;

    if (user.debtLimit > 0 && (user.debt + actualPrice) > user.debtLimit) {
      const kb = new InlineKeyboard().text(t.back, "back_main");
      await ctx.editMessageText(t.debtLimitReached, { reply_markup: kb });
      return;
    }

    const categoryName = product.category.parent
      ? `${product.category.parent.name} > ${product.category.name}`
      : product.category.name;

    if (product.personalAccount) {
      try {
        await ctx.editMessageText(t.confirmBuyApproved(categoryName, product.title, actualPrice));
      } catch {}
      userState.set(telegramUserId, {
        action: "personal_account",
        data: { productId: prodId, userId: user.id, actualPrice },
      });
      const kb = new InlineKeyboard().text(t.cancel, "cancel_personal");
      await ctx.api.sendMessage(telegramUserId, "ئیمەیڵ و پاسۆڕدی ئەکاونتەکە بنێرە، هەر کە کارەکە تەواو بوو ئاگادارت دەکەمەوە لە بۆت.");
      return;
    }

    let createdOrderId: number;
    let updatedUser: { debt: number } | null = null;

    if (product.autoDeliver) {
      const stockItem = await prisma.stockItem.findFirst({
        where: { productId: prodId, sold: false },
        orderBy: { createdAt: "asc" },
      });

      if (!stockItem) {
        const kb = new InlineKeyboard().text(t.back, "back_main");
        await ctx.editMessageText(t.outOfStock, { reply_markup: kb });
        return;
      }

      try {
        await ctx.editMessageText(t.confirmBuyApproved(categoryName, product.title, actualPrice));
      } catch {}

      const order = await prisma.order.create({
        data: { userId: user.id, productId: prodId, delivered: true },
      });
      createdOrderId = order.id;

      updatedUser = await prisma.user.update({
        where: { id: user.id },
        data: { debt: { increment: actualPrice } },
      });

      await prisma.stockItem.update({
        where: { id: stockItem.id },
        data: { sold: true, orderId: order.id },
      });

      await ctx.api.sendMessage(telegramUserId, t.purchaseSuccess(stockItem.content), { parse_mode: "HTML" });
      await ctx.api.sendMessage(
        telegramUserId,
        t.buyerOrderReceipt(createdOrderId, categoryName, product.title, actualPrice, updatedUser.debt)
      );
    } else {
      try {
        await ctx.editMessageText(t.confirmBuyApproved(categoryName, product.title, actualPrice));
      } catch {}

      const order = await prisma.order.create({
        data: { userId: user.id, productId: prodId, delivered: false },
      });
      createdOrderId = order.id;

      updatedUser = await prisma.user.update({
        where: { id: user.id },
        data: { debt: { increment: actualPrice } },
      });

      await ctx.api.sendMessage(telegramUserId, t.purchaseManualSuccess);
      await ctx.api.sendMessage(
        telegramUserId,
        t.buyerOrderReceipt(createdOrderId, categoryName, product.title, actualPrice, updatedUser.debt)
      );

      const deliverKb = new InlineKeyboard().text("✅ Done", `admin_deliver_${order.id}`);
      for (const adminId of config.adminIds) {
        try {
          await ctx.api.sendMessage(
            adminId,
            t.manualOrderNotify(order.id, ctx.from!.first_name || "?", ctx.from!.username, product.title, product.category.name, actualPrice),
            { reply_markup: deliverKb }
          );
        } catch {}
      }
    }

    const prodInfo = await prisma.product.findUnique({ where: { id: prodId }, include: { category: true } });
    if (updatedUser && prodInfo) {
      const msg = t.orderNotifyAdmin(
        ctx.from!.first_name || "?",
        ctx.from!.username,
        prodInfo.title,
        prodInfo.category.name,
        actualPrice,
        updatedUser.debt
      );
      for (const adminId of config.adminIds) {
        try { await ctx.api.sendMessage(adminId, msg); } catch {}
      }

      if (prodInfo.autoDeliver) {
        const remaining = await prisma.stockItem.count({
          where: { productId: prodId, sold: false },
        });
        if (remaining <= prodInfo.lowStockAlert && remaining > 0) {
          for (const adminId of config.adminIds) {
            try { await ctx.api.sendMessage(adminId, t.lowStockAlert(prodInfo.title, remaining)); } catch {}
          }
        }
      }
    }
  } finally {
    buyingUsers.delete(telegramUserId);
  }
}

export async function handleBackShop(ctx: Context) {
  await ctx.answerCallbackQuery();
  await handleShopInline(ctx);
}

async function handleShopInline(ctx: Context) {
  const categories = await prisma.category.findMany({
    where: { parentId: null },
    orderBy: { name: "asc" },
  });
  const kb = new InlineKeyboard();
  if (categories.length === 0) {
    kb.text(t.back, "back_main");
    await ctx.editMessageText(t.noCategories, { reply_markup: kb });
    return;
  }
  for (const cat of categories) {
    kb.text(cat.name, `cat_${cat.id}`).row();
  }
  kb.text(t.back, "back_main");
  await ctx.editMessageText(t.selectCategory, { reply_markup: kb });
}

export async function handlePersonalDone(ctx: Context) {
  await ctx.answerCallbackQuery();
  const parts = ctx.callbackQuery!.data!.replace("personal_done_", "").split("_");
  const orderId = parseInt(parts[0]);
  const buyerId = parseInt(parts[1]);
  const existing = await prisma.order.findUnique({ where: { id: orderId } });
  if (!existing) {
    await ctx.api.sendMessage(ctx.from!.id, "❌ Order not found.");
    return;
  }
  const order = await prisma.order.update({
    where: { id: orderId },
    data: { delivered: true },
    include: { user: true, product: { include: { category: { include: { parent: true } } } } },
  });
  let sent = false;
  try {
    await ctx.api.sendMessage(buyerId, "پیرۆزە!\nکارەکە تەواوکرا✅");
    sent = true;
  } catch {}
  try {
    await ctx.editMessageReplyMarkup({ reply_markup: { inline_keyboard: [] } });
  } catch {}
  const catName = order.product.category.parent
    ? `${order.product.category.parent.name} > ${order.product.category.name}`
    : order.product.category.name;
  await ctx.api.sendMessage(
    ctx.from!.id,
    sent
      ? t.orderDeliveredTo(order.id, order.user.firstName || "?", order.user.username, catName, order.product.title)
      : t.orderDeliverFailed(order.id, order.user.firstName || "?", order.user.username, catName, order.product.title)
  );
}

export async function handleCancelPersonal(ctx: Context) {
  await ctx.answerCallbackQuery();
  clearUserState(ctx.from!.id);
  await ctx.api.sendMessage(ctx.from!.id, t.cancelled);
}

export async function handleUserMessage(ctx: Context) {
  const state = userState.get(ctx.from!.id);
  if (!state) return false;

  if (state.action === "personal_account") {
    const accountDetails = ctx.message?.text;
    if (!accountDetails) return false;

    const product = await prisma.product.findUnique({
      where: { id: state.data.productId },
      include: { category: { include: { parent: true } } },
    });
    if (!product) { clearUserState(ctx.from!.id); return true; }

    const order = await prisma.order.create({
      data: { userId: state.data.userId, productId: product.id, delivered: false },
    });

    const updatedUser = await prisma.user.update({
      where: { id: state.data.userId },
      data: { debt: { increment: state.data.actualPrice } },
    });

    clearUserState(ctx.from!.id);

    const categoryName = product.category.parent
      ? `${product.category.parent.name} > ${product.category.name}`
      : product.category.name;

    await ctx.reply(`✅ ئەکاونتەکەت وەرگیرا!\n\n💰 ${state.data.actualPrice.toLocaleString()} دینار زیادکرا بە قەرزەکەت.`);
    await ctx.api.sendMessage(
      ctx.from!.id,
      t.buyerOrderReceipt(order.id, categoryName, product.title, state.data.actualPrice, updatedUser.debt)
    );

    const doneKb = new InlineKeyboard().text("✅ Done", `personal_done_${order.id}_${ctx.from!.id}`);
    for (const adminId of config.adminIds) {
      try {
        await ctx.api.sendMessage(
          adminId,
          `👤 Personal Account Order!\n\n📋 Order #${order.id}\n👤 ${ctx.from!.first_name || "?"}${ctx.from!.username ? ` (@${ctx.from!.username})` : ""}\n📦 ${product.category.name} > ${product.title}\n💰 Price: ${state.data.actualPrice.toLocaleString()} IQD\n\n🔑 Account Details:\n<code>${accountDetails}</code>`,
          { reply_markup: doneKb, parse_mode: "HTML" }
        );
      } catch {}
    }
    return true;
  }

  return false;
}
