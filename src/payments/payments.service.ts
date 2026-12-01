import {
  Injectable,
  Logger,
  BadRequestException,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { MercadoPagoConfig, Preference, Payment } from 'mercadopago';
import { ProductVariationsService } from '@app/products/products.service';
import { UsersService } from '@app/users/users.service';
import { CheckoutItemDto } from './dto/checkout.dto';
import { PreferenceRequest } from 'mercadopago/dist/clients/preference/commonTypes';
import { PaymentData } from './types/payment.types';
import type { CardPaymentResult, MpThreeDsInfo } from './types/payment.types';
import { OrderService } from './services/order.service';
import { CartService } from '@app/cart/cart.service';
import { Cart } from '@app/cart/entities/cart.entity';
import { Order, OrderStatus } from './entities/order.entity';
import { PromotionsService } from '@app/site/promotions.service';
import {
  MERCADOPAGO_SURCHARGE_RATE,
  MERCADOPAGO_MAX_INSTALLMENTS,
  PICKUP_DEPOSIT_RATE,
  TRANSFER_DISCOUNT_RATE,
} from './payment-method.config';
import { EmailService } from '@app/notifications/email.service';
import {
  orderEmailFor,
  shopNotificationEmail,
  shopOrderEmailFor,
} from '@app/notifications/order-emails';

interface PreferenceItem {
  id: string;
  title: string;
  quantity: number;
  unit_price: number;
  currency_id?: string;
}

// Surcharge rates and per-method MP restrictions live in
// payment-method.config.ts (account_money +10%, credit_card +15%).

/**
 * Stock-hold lifecycle. Checkout reserves stock BEFORE payment, so an
 * abandoned MP checkout holds stock hostage. The MP preference expires at
 * CHECKOUT_EXPIRATION_MINUTES (MP stops accepting the payment), and the
 * hold is released after STOCK_HOLD_RELEASE_MINUTES (> expiration, so a
 * payment can never land on an already-released order).
 */
export const CHECKOUT_EXPIRATION_MINUTES = 60;
export const STOCK_HOLD_RELEASE_MINUTES = 90;
// Offline (transfer/cash) orders legitimately take days to coordinate by
// WhatsApp, so their stock hold is released on a much longer window.
export const TRANSFER_RELEASE_DAYS = 14;

/** Timeout for MercadoPago calls (their SDK has none). */
const MP_TIMEOUT_MS = 10_000;
/** Preference creation can be a bit slower than a plain read. */
const MP_PREFERENCE_TIMEOUT_MS = 15_000;
/** Charging a tokenized card is slower than a read (issuer round-trip). */
const MP_PAYMENT_TIMEOUT_MS = 25_000;

@Injectable()
export class PaymentsService {
  private client: MercadoPagoConfig;
  private readonly logger = new Logger(PaymentsService.name);

  constructor(
    private configService: ConfigService,
    private productsService: ProductVariationsService,
    private usersService: UsersService,
    private orderService: OrderService,
    private cartService: CartService,
    private emailService: EmailService,
    private readonly promotions: PromotionsService,
    @InjectDataSource()
    private readonly dataSource: DataSource,
  ) {
    this.client = new MercadoPagoConfig({
      accessToken: this.configService.getOrThrow<string>(
        'MERCADO_PAGO_ACCESS_TOKEN',
      ),
    });
  }

  /**
   * Reserve stock and create the Order in a single transaction with a
   * pessimistic_write lock on the involved variations. Stock is decremented
   * BEFORE the MercadoPago call so concurrent checkouts can never oversell.
   * If the MP API call fails, compensateFailedCheckout restores the stock
   * and marks the order CANCELLED.
   */
  async createCheckoutPreferenceFromCart(
    cart: Cart,
    userId?: string,
    sessionId?: string,
    contact: {
      customerEmail?: string;
      customerPhone?: string;
      customerDni?: string;
      deliveryMethod?: 'delivery' | 'pickup';
      deliveryAddress?: string;
    } = {},
    idempotencyKey?: string,
  ) {
    if (userId) {
      await this.usersService.findById(userId);
    }
    if (!cart.items || cart.items.length === 0) {
      throw new BadRequestException('Cart is empty');
    }

    // Idempotent replay: if this exact attempt already created a live order,
    // return its existing MP preference instead of creating another order.
    if (idempotencyKey) {
      const existing = await this.orderService.findLiveByCheckoutKey(
        userId,
        sessionId,
        idempotencyKey,
      );
      if (existing?.preferenceId) {
        // Reuse only while MP still accepts it. Past the expiration window the
        // link would fail on MP's side, so let the flow create a fresh order.
        const ageMs = Date.now() - new Date(existing.createdAt).getTime();
        if (ageMs < CHECKOUT_EXPIRATION_MINUTES * 60_000) {
          // No MP round-trip on a retry: the Checkout Pro URL is deterministic
          // and a slow `preference.get` was leaving the shopper on "Procesando".
          return {
            id: existing.preferenceId,
            checkoutUrl: this.checkoutUrlForPreference(existing.preferenceId),
          };
        }
      }
    }

    // A shopper has at most one live checkout: starting a new one (e.g.
    // switching payment method) supersedes their previous pending orders —
    // stock back, order cancelled, old MP preference expired so it can't
    // be paid afterwards. Without this, toggling methods kept stacking
    // stock holds for 90 minutes each.
    await this.supersedePendingCheckouts(userId, sessionId).catch((err) =>
      this.logger.warn(`supersedePendingCheckouts failed: ${err.message}`),
    );

    // Lazy hold release: before reserving new stock, return the stock of
    // abandoned checkouts. Serverless has no background workers, so this —
    // plus the daily cron (GET /api/cron/release-stock) — keeps expired
    // holds from starving the catalogue. Never blocks the checkout.
    await this.releaseExpiredCheckouts().catch((err) =>
      this.logger.warn(`releaseExpiredCheckouts failed: ${err.message}`),
    );

    const checkoutItems: CheckoutItemDto[] = cart.items.map((item) => ({
      id: item.productVariationId,
      quantity: item.quantity,
    }));
    const { promos, totalAmount } = await this.priceCartForMercadoPago(cart);

    // Phase 1 — order create (no network calls inside). Products are made to
    // order, so nothing is reserved or decremented.
    const order = await this.dataSource.transaction(async (manager) => {
      return this.orderService.createOrderInTx(manager, {
        userId,
        sessionId,
        items: checkoutItems,
        totalAmount,
        customerEmail: contact.customerEmail,
        customerPhone: contact.customerPhone,
        customerDni: contact.customerDni,
        deliveryMethod: contact.deliveryMethod,
        deliveryAddress: contact.deliveryAddress,
        checkoutKey: idempotencyKey,
      });
    });

    // Phase 2 — call MercadoPago after COMMIT. If it fails, compensate.
    try {
      const items = await Promise.all(
        cart.items.map((item, index) =>
          this.mapCartItemToPreferenceItem(
            item,
            MERCADOPAGO_SURCHARGE_RATE,
            promos[index] ?? { offline: 0, mp: 0 },
          ),
        ),
      );

      const expiresAt = new Date(
        Date.now() + CHECKOUT_EXPIRATION_MINUTES * 60_000,
      );
      const preferenceData: PreferenceRequest = {
        items,
        // No surcharge: list price for every method. The shopper freely
        // chooses how many installments to finance through MercadoPago.
        payment_methods: {
          installments: MERCADOPAGO_MAX_INSTALLMENTS,
          default_installments: 1,
        },
        // MP stops accepting this payment after the stock hold window, so
        // a released hold can never be paid afterwards.
        expires: true,
        expiration_date_to: expiresAt.toISOString().replace('Z', '+00:00'),
        back_urls: {
          success: this.configService.getOrThrow<string>(
            'MERCADO_PAGO_SUCCESS_URL',
          ),
          failure: this.configService.getOrThrow<string>(
            'MERCADO_PAGO_FAILURE_URL',
          ),
          pending: this.configService.getOrThrow<string>(
            'MERCADO_PAGO_PENDING_URL',
          ),
        },
        auto_return: 'approved',
        statement_descriptor: 'LEGAS MUEBLES',
        external_reference: order.id,
        notification_url: this.configService.getOrThrow<string>(
          'MERCADO_PAGO_WEBHOOK_URL',
        ),
      };

      const preference = new Preference(this.client);
      const response = await this.withTimeout(
        preference.create({ body: preferenceData }),
        MP_PREFERENCE_TIMEOUT_MS,
        'MercadoPago preference',
      );
      // Remember the preference so a later supersede can expire it in MP.
      if (response.id) {
        await this.orderService
          .setPreferenceId(order.id, response.id)
          .catch((err) =>
            this.logger.warn(
              `could not store preferenceId for order ${order.id}: ${err.message}`,
            ),
          );
      }
      return { ...response, checkoutUrl: this.resolveCheckoutUrl(response) };
    } catch (error: any) {
      this.logger.error(
        `MercadoPago preference failed for order ${order.id}: ${error.message}`,
      );
      await this.compensateFailedCheckout(order.id);
      throw new Error(
        `Failed to create Mercado Pago preference: ${error.message}`,
      );
    }
  }

  /**
   * Checkout URL the shopper should be sent to. Uses the sandbox URL when
   * MERCADOPAGO_SANDBOX=true (test credentials), the production one otherwise.
   */
  private resolveCheckoutUrl(pref: {
    init_point?: string;
    sandbox_init_point?: string;
  }): string {
    const sandbox =
      this.configService.get<string>('MERCADOPAGO_SANDBOX') === 'true';
    const url = sandbox ? pref.sandbox_init_point : pref.init_point;
    return url ?? pref.init_point ?? pref.sandbox_init_point ?? '';
  }

  /**
   * Checkout Pro URL for a known preference id. Building it locally avoids an
   * MP round-trip on idempotent retries (and therefore avoids hanging the
   * shopper when MP is slow).
   */
  private checkoutUrlForPreference(preferenceId: string): string {
    const sandbox =
      this.configService.get<string>('MERCADOPAGO_SANDBOX') === 'true';
    const base = sandbox
      ? 'https://sandbox.mercadopago.com.ar'
      : 'https://www.mercadopago.com.ar';
    return `${base}/checkout/v1/redirect?pref_id=${encodeURIComponent(
      preferenceId,
    )}`;
  }

  /**
   * MercadoPago's SDK has no request timeout; a stuck call used to hang the
   * serverless function until Vercel killed it, leaving the browser on
   * "Procesando" forever. Fail fast instead.
   */
  private async withTimeout<T>(
    promise: Promise<T>,
    ms: number,
    label: string,
  ): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`${label} timed out after ${ms}ms`)),
        ms,
      );
    });
    try {
      return await Promise.race([promise, timeout]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * Offline checkout (transfer/cash): reserve stock and create the order at
   * the discounted transfer price, status PENDING_TRANSFER. No MercadoPago
   * preference — payment is coordinated by WhatsApp afterwards. Sends the
   * "order received" email. Returns the created order.
   */
  async createOfflineOrder(
    cart: Cart,
    userId?: string,
    sessionId?: string,
    contact: {
      customerEmail?: string;
      customerPhone?: string;
      customerDni?: string;
      deliveryMethod?: 'delivery' | 'pickup';
      deliveryAddress?: string;
    } = {},
  ): Promise<Order> {
    if (userId) {
      await this.usersService.findById(userId);
    }
    if (!cart.items || cart.items.length === 0) {
      throw new BadRequestException('Cart is empty');
    }

    await this.supersedePendingCheckouts(userId, sessionId).catch((err) =>
      this.logger.warn(`supersedePendingCheckouts failed: ${err.message}`),
    );
    await this.releaseExpiredCheckouts().catch((err) =>
      this.logger.warn(`releaseExpiredCheckouts failed: ${err.message}`),
    );

    const checkoutItems: CheckoutItemDto[] = cart.items.map((item) => ({
      id: item.productVariationId,
      quantity: item.quantity,
    }));
    // Transfer/cash pays the discounted price (MP keeps the list price).
    const totalAmount =
      Math.round(Number(cart.totalPrice) * (1 - TRANSFER_DISCOUNT_RATE) * 100) /
      100;

    // Pickup + cash/transfer requires a 50% deposit by transfer; the balance is
    // collected on pickup. Shipments and MercadoPago never use a deposit.
    const isPickup = contact.deliveryMethod === 'pickup';
    const depositAmount = isPickup
      ? Math.round(totalAmount * PICKUP_DEPOSIT_RATE * 100) / 100
      : undefined;
    const balanceAmount = isPickup
      ? Math.round((totalAmount - depositAmount!) * 100) / 100
      : undefined;

    const order = await this.dataSource.transaction(async (manager) => {
      return this.orderService.createOrderInTx(manager, {
        userId,
        sessionId,
        items: checkoutItems,
        totalAmount,
        customerEmail: contact.customerEmail,
        customerPhone: contact.customerPhone,
        customerDni: contact.customerDni,
        deliveryMethod: contact.deliveryMethod,
        deliveryAddress: contact.deliveryAddress,
        status: OrderStatus.PENDING_TRANSFER,
        depositAmount,
        balanceAmount,
      });
    });

    // Clear the cart now (offline orders have no webhook to do it later).
    await this.clearCartAfterPayment(userId, sessionId).catch(() => undefined);

    if (order.customerEmail) {
      const email = orderEmailFor(OrderStatus.PENDING_TRANSFER, order.id);
      if (email) {
        // Awaited: on serverless the function freezes as soon as it
        // responds, so a floating promise can lose the email.
        await this.emailService.send(
          order.customerEmail,
          email.subject,
          email.text,
        );
      }
    }
    await this.notifyShop(order, 'new_order');
    return order;
  }

  /**
   * Supersede the shopper's own pending checkouts: expire their MP
   * preferences (best effort — the payment link stops working) and
   * compensate the orders (stock back, CANCELLED).
   */
  private async supersedePendingCheckouts(
    userId?: string,
    sessionId?: string,
  ): Promise<void> {
    const pending = await this.orderService.findPendingForOwner(
      userId,
      sessionId,
    );
    for (const order of pending) {
      if (order.preferenceId) {
        await this.expirePreference(order.preferenceId);
      }
      await this.compensateFailedCheckout(order.id, 'expired');
    }
    if (pending.length > 0) {
      this.logger.log(
        `Superseded ${pending.length} pending checkout(s) for ${userId ?? sessionId}`,
      );
    }
  }

  /** Best-effort: make an MP preference unpayable right now. */
  private async expirePreference(preferenceId: string): Promise<void> {
    try {
      const preference = new Preference(this.client);
      await this.withTimeout(
        preference.update({
          id: preferenceId,
          // Partial update: MP only touches the fields sent, but the SDK type
          // demands the full PreferenceRequest (items included) — cast around it.
          updatePreferenceRequest: {
            expires: true,
            expiration_date_to: new Date(Date.now() + 1000)
              .toISOString()
              .replace('Z', '+00:00'),
          } as unknown as PreferenceRequest,
        }),
        MP_TIMEOUT_MS,
        'MercadoPago preference expiry',
      );
    } catch (error: any) {
      this.logger.warn(
        `could not expire preference ${preferenceId}: ${error.message}`,
      );
    }
  }

  /**
   * Release the stock held by abandoned checkouts: orders still in
   * PROCESSING_PAYMENT older than STOCK_HOLD_RELEASE_MINUTES get their
   * stock restored and are cancelled. Returns how many were released.
   * Idempotent and safe to run concurrently (compensation locks rows and
   * re-checks status inside the transaction).
   */
  async releaseExpiredCheckouts(): Promise<number> {
    const expired = await this.orderService.findExpiredProcessingPayment(
      STOCK_HOLD_RELEASE_MINUTES,
    );
    for (const order of expired) {
      await this.compensateFailedCheckout(order.id, 'expired');
    }
    if (expired.length > 0) {
      this.logger.log(`Released ${expired.length} expired stock hold(s)`);
    }
    return expired.length;
  }

  /**
   * Cancel abandoned offline (transfer/cash) orders older than
   * TRANSFER_RELEASE_DAYS and restore their stock. Idempotent.
   */
  async releaseExpiredTransfers(): Promise<number> {
    const expired = await this.orderService.findExpiredPendingTransfer(
      TRANSFER_RELEASE_DAYS,
    );
    for (const order of expired) {
      await this.compensateFailedCheckout(order.id, 'expired');
    }
    if (expired.length > 0) {
      this.logger.log(`Released ${expired.length} expired transfer(s)`);
    }
    return expired.length;
  }

  /**
   * Restore stock and mark the order `expired` (abandoned hold) or `cancelled`
   * (rejected payment). Idempotent — repeated calls after the order has
   * already been compensated are no-ops. Never cancels an order that has an
   * approved/pending payment (the webhook may still be in flight).
   */
  /**
   * Internal notification to the shop. Fire-and-forget: a mail hiccup must
   * never break checkout or a webhook.
   */
  private async notifyShop(
    order: Order,
    event: 'new_order' | 'payment_approved' | 'payment_rejected',
  ): Promise<void> {
    try {
      const email = shopOrderEmailFor(order, event);
      await this.emailService.send(
        shopNotificationEmail(),
        email.subject,
        email.text,
      );
    } catch (error: any) {
      this.logger.warn(`shop notification failed: ${error.message}`);
    }
  }

  private async compensateFailedCheckout(
    orderId: string,
    reason: 'expired' | 'cancelled' = 'cancelled',
  ): Promise<void> {
    const order = await this.orderService.findById(orderId);
    if (!order) {
      this.logger.warn(`compensate: order ${orderId} not found`);
      return;
    }
    const releasable: OrderStatus[] = [
      OrderStatus.PROCESSING_PAYMENT,
      OrderStatus.PENDING_TRANSFER,
    ];
    if (!releasable.includes(order.status)) {
      return;
    }

    // Never cancel an order that was actually paid: a webhook may still be in
    // flight and already recorded an approved/pending payment.
    if (await this.orderService.hasLivePayment(orderId)) {
      this.logger.warn(
        `compensate: order ${orderId} has an approved/pending payment — not cancelling`,
      );
      return;
    }

    const target =
      reason === 'expired' ? OrderStatus.EXPIRED : OrderStatus.CANCELLED;

    const compensated = await this.dataSource.transaction(async (manager) => {
      // Claim the compensation atomically: only the caller that flips the
      // order out of its pre-payment state wins. Protects against concurrent
      // release (lazy + cron) and against cancelling an order a webhook just
      // marked as paid.
      const claimed = await manager
        .getRepository(Order)
        .createQueryBuilder()
        .update(Order)
        .set({ status: target })
        .where('id = :id AND status IN (:...releasable)', {
          id: orderId,
          releasable,
        })
        .execute();
      if (!claimed.affected) return false;

      // No stock to restore: products are made to order.
      return true;
    });
    if (compensated) {
      this.logger.log(`Compensated stock + ${target} order ${orderId}`);
    }
  }

  /**
   * Catalogue prices are cash/transfer prices. MercadoPago carries a flat
   * surcharge (any method) — applied to the order total and to every MP
   * preference item so the charge matches the frontend summary.
   *
   * Promotions per item:
   *  - `offline` promos are undone here: a cash-only discount must not
   *    leak into the card price (card payers keep paying the list price).
   *  - `mercadopago` promos reduce the surcharged price.
   *
   * Shared by Checkout Pro and the on-site card form so both charge the
   * exact same amount.
   */
  private async priceCartForMercadoPago(cart: Cart): Promise<{
    promos: { offline: number; mp: number }[];
    totalAmount: number;
  }> {
    const promos = await Promise.all(
      cart.items.map(async (item) => ({
        offline: await this.promotions.percentForVariation(
          item.productVariationId,
          'offline',
        ),
        mp: await this.promotions.percentForVariation(
          item.productVariationId,
          'mp',
        ),
      })),
    );
    const hasPromo = promos.some((p) => p.offline > 0 || p.mp > 0);

    const totalAmount = hasPromo
      ? Math.round(
          cart.items.reduce((sum, item, index) => {
            const unit = Number(item.price) / item.quantity;
            const { offline, mp } = promos[index];
            const base = unit / (1 - offline / 100);
            const mpUnit =
              Math.round(
                base * (1 + MERCADOPAGO_SURCHARGE_RATE) * (1 - mp / 100) * 100,
              ) / 100;
            return sum + mpUnit * item.quantity;
          }, 0) * 100,
        ) / 100
      : Math.round(
          Number(cart.totalPrice) * (1 + MERCADOPAGO_SURCHARGE_RATE) * 100,
        ) / 100;

    return { promos, totalAmount };
  }

  /**
   * Step 1 of the on-site card flow: reserve the order at the MercadoPago
   * price and return the amount the Card Payment Brick must tokenize.
   *
   * No preference is created — the shopper never leaves the site. The order
   * is a normal `processing_payment` hold, so the same sweeps (supersede,
   * lazy release, cron) apply if the shopper abandons the form.
   */
  async createCardIntent(
    cart: Cart,
    userId?: string,
    sessionId?: string,
    contact: {
      customerEmail?: string;
      customerPhone?: string;
      customerDni?: string;
      deliveryMethod?: 'delivery' | 'pickup';
      deliveryAddress?: string;
    } = {},
    idempotencyKey?: string,
  ): Promise<{ orderId: string; amount: number }> {
    if (userId) {
      await this.usersService.findById(userId);
    }
    if (!cart.items || cart.items.length === 0) {
      throw new BadRequestException('Cart is empty');
    }

    // Re-click / retry: reuse the hold created by the previous attempt.
    if (idempotencyKey) {
      const existing = await this.orderService.findLiveByCheckoutKeyAny(
        userId,
        sessionId,
        idempotencyKey,
      );
      if (existing) {
        return {
          orderId: existing.id,
          amount: Number(existing.totalAmount),
        };
      }
    }

    await this.supersedePendingCheckouts(userId, sessionId).catch((err) =>
      this.logger.warn(`supersedePendingCheckouts failed: ${err.message}`),
    );
    await this.releaseExpiredCheckouts().catch((err) =>
      this.logger.warn(`releaseExpiredCheckouts failed: ${err.message}`),
    );

    const checkoutItems: CheckoutItemDto[] = cart.items.map((item) => ({
      id: item.productVariationId,
      quantity: item.quantity,
    }));
    const { totalAmount } = await this.priceCartForMercadoPago(cart);

    const order = await this.dataSource.transaction((manager) =>
      this.orderService.createOrderInTx(manager, {
        userId,
        sessionId,
        items: checkoutItems,
        totalAmount,
        customerEmail: contact.customerEmail,
        customerPhone: contact.customerPhone,
        customerDni: contact.customerDni,
        deliveryMethod: contact.deliveryMethod,
        deliveryAddress: contact.deliveryAddress,
        checkoutKey: idempotencyKey,
      }),
    );

    return { orderId: order.id, amount: Number(order.totalAmount) };
  }

  /**
   * Step 2 of the on-site card flow: charge the token the Brick produced.
   *
   * The amount always comes from the stored order — never from the client.
   * The payment is then pushed through the SAME state machine the webhook
   * uses (`handlePaymentNotification`), so stock, emails, cart clearing and
   * the order status behave identically in both flows.
   */
  async createCardPayment(
    dto: {
      orderId: string;
      token: string;
      paymentMethodId: string;
      installments: number;
      issuerId?: string;
      payer: {
        email: string;
        identification?: { type: string; number: string };
        firstName?: string;
        lastName?: string;
      };
    },
    userId?: string,
    sessionId?: string,
  ): Promise<CardPaymentResult> {
    const order = await this.orderService.findForCustomerById(
      dto.orderId,
      userId,
      sessionId,
    );
    if (!order) {
      throw new NotFoundException('Order not found');
    }
    if (order.status !== OrderStatus.PROCESSING_PAYMENT) {
      // Already paid/expired: never charge twice, report the current state.
      throw new BadRequestException(
        `Order is not awaiting payment (status: ${order.status})`,
      );
    }

    const payment = new Payment(this.client);
    let response;
    try {
      response = await this.withTimeout(
        payment.create({
          body: {
            transaction_amount: Number(order.totalAmount),
            token: dto.token,
            description: `Pedido ${order.id.slice(0, 8).toUpperCase()}`,
            installments: Number(dto.installments) || 1,
            payment_method_id: dto.paymentMethodId,
            ...(dto.issuerId ? { issuer_id: Number(dto.issuerId) } : {}),
            payer: {
              email: dto.payer.email || order.customerEmail || undefined,
              ...(dto.payer.identification
                ? {
                    identification: {
                      type: dto.payer.identification.type,
                      number: dto.payer.identification.number,
                    },
                  }
                : {}),
              ...(dto.payer.firstName
                ? { first_name: dto.payer.firstName }
                : {}),
              ...(dto.payer.lastName ? { last_name: dto.payer.lastName } : {}),
            },
            external_reference: order.id,
            statement_descriptor: 'LEGAS MUEBLES',
            notification_url: this.configService.getOrThrow<string>(
              'MERCADO_PAGO_WEBHOOK_URL',
            ),
          },
          requestOptions: { idempotencyKey: `card-${order.id}-${dto.token}` },
        }),
        MP_PAYMENT_TIMEOUT_MS,
        'MercadoPago card payment',
      );
    } catch (error: any) {
      this.logger.error(
        `MercadoPago card payment failed for order ${order.id}: ${error.message}`,
      );
      throw new BadRequestException(
        this.translateMpError(error) ||
          'No pudimos procesar el pago con la tarjeta.',
      );
    }

    if (!response?.id) {
      throw new BadRequestException('MercadoPago no devolvió un pago válido.');
    }

    // Same pipeline as the webhook (idempotent by payment id). Failures here
    // must not break the response: the webhook will retry the same payment.
    try {
      await this.handlePaymentNotification(response.id);
    } catch (error: any) {
      this.logger.warn(
        `card payment ${response.id} created but not applied yet: ${error.message}`,
      );
    }

    const threeDs = (response as { three_ds_info?: MpThreeDsInfo })
      .three_ds_info;

    return {
      orderId: order.id,
      paymentId: String(response.id),
      status: String(response.status ?? ''),
      statusDetail: String(response.status_detail ?? ''),
      statusMessage: this.cardStatusMessage(
        String(response.status ?? ''),
        String(response.status_detail ?? ''),
      ),
      threeDs: threeDs?.creq
        ? {
            externalResourceUrl: threeDs.external_resource_url ?? '',
            creq: threeDs.creq,
          }
        : undefined,
    };
  }

  /** Current state of a card order, polled by the shopper after a 3DS challenge. */
  async getCardOrderStatus(
    orderId: string,
    userId?: string,
    sessionId?: string,
  ): Promise<{ orderId: string; status: OrderStatus }> {
    const order = await this.orderService.findForCustomerById(
      orderId,
      userId,
      sessionId,
    );
    if (!order) {
      throw new NotFoundException('Order not found');
    }
    return { orderId: order.id, status: order.status };
  }

  /** Shopper-facing message for a card result. */
  private cardStatusMessage(status: string, statusDetail: string): string {
    if (status === 'approved') return 'Pago aprobado.';
    if (status === 'pending' || status === 'in_process') {
      return statusDetail === 'pending_challenge'
        ? 'Falta la verificación del banco.'
        : 'El pago quedó pendiente de acreditación.';
    }
    if (status === 'rejected' || status === 'failed') {
      const byDetail: Record<string, string> = {
        cc_rejected_insufficient_amount:
          'La tarjeta no tiene fondos suficientes.',
        cc_rejected_bad_filled_security_code:
          'El código de seguridad es incorrecto.',
        cc_rejected_bad_filled_date: 'La fecha de vencimiento es incorrecta.',
        cc_rejected_bad_filled_card_number:
          'El número de tarjeta es incorrecto.',
        cc_rejected_call_for_authorize:
          'Tenés que autorizar el pago con tu banco.',
        cc_rejected_high_risk: 'El banco rechazó la operación por seguridad.',
        cc_rejected_max_attempts: 'Superaste los intentos permitidos.',
        cc_rejected_other_reason: 'El banco rechazó el pago.',
      };
      return byDetail[statusDetail] ?? 'El pago fue rechazado.';
    }
    return 'No pudimos completar el pago.';
  }

  /** Best-effort readable message for a MercadoPago API error. */
  private translateMpError(error: any): string | null {
    const cause = error?.cause ?? error?.error?.cause ?? error?.response?.cause;
    const first = Array.isArray(cause) ? cause[0] : cause;
    const description = first?.description ?? first?.code;
    return typeof description === 'string' ? description : null;
  }

  private async mapCartItemToPreferenceItem(
    cartItem: any,
    surchargeRate: number,
    promo: { offline: number; mp: number },
  ): Promise<PreferenceItem> {
    const product = await this.productsService.findByIdWithDetails(
      cartItem.productVariationId,
    );

    if (!product) {
      throw new Error(
        `Product with id ${cartItem.productVariationId} not found`,
      );
    }

    return {
      id: cartItem.productVariationId.toString(),
      quantity: cartItem.quantity,
      title: product.name,
      // Method-dependent surcharge — see createCheckoutPreferenceFromCart.
      unit_price:
        Math.round(
          (Number(cartItem.price) /
            cartItem.quantity /
            (1 - promo.offline / 100)) *
            (1 + surchargeRate) *
            (1 - promo.mp / 100) *
            100,
        ) / 100,
      currency_id: 'ARS',
    };
  }

  /**
   * Accepts both MercadoPago notification formats:
   *  - current webhooks: JSON body with `type` + `data.id`
   *  - legacy IPN ("Pago (legacy)"): query params `topic=payment&id=123`
   * Either way the payment is re-read from the MP API, so the order state is
   * always driven by MercadoPago and never by the payload.
   */
  async handleWebhookNotification(
    body: Record<string, any> = {},
    query: Record<string, string> = {},
  ) {
    const type = (body.type ?? query.topic ?? query.type ?? '') as string;
    const paymentId =
      (body?.data?.id as string | number | undefined) ??
      query['data.id'] ??
      query.id;

    this.logger.log(
      `Webhook received: type=${type} paymentId=${paymentId ?? 'n/a'} ` +
        `format=${body.type ? 'webhook' : 'legacy'}`,
    );

    if (type !== 'payment' || !paymentId) {
      this.logger.warn(
        `Ignoring webhook type="${type}" (paymentId=${paymentId ?? 'n/a'})`,
      );
      return { status: 'success' };
    }

    try {
      await this.handlePaymentNotification(paymentId);
      return { status: 'success' };
    } catch (error: any) {
      this.logger.error(
        `Error processing webhook: ${error.message}`,
        error.stack,
      );
      // Ack anyway: MP retries on non-2xx, and a persistent error would just
      // flood the endpoint. The payment stays pending and is reconciled by the
      // next notification or a manual check.
      return { status: 'error' };
    }
  }

  /**
   * Verify a payment on demand when the shopper comes back from MercadoPago.
   * The webhook is authoritative, but it can land a few seconds after the
   * redirect; the success page would otherwise show "confirmando" for a payment
   * that already went through. Only payments belonging to the order are
   * processed, and `handlePaymentNotification` stays idempotent.
   */
  async verifyPaymentForOrder(
    orderId: string,
    paymentId?: string,
  ): Promise<void> {
    if (!paymentId) return;

    const payment = new Payment(this.client);
    let response;
    try {
      response = await this.withTimeout(
        payment.get({ id: paymentId }),
        MP_TIMEOUT_MS,
        'MercadoPago payment read',
      );
    } catch (error: any) {
      // Still not visible on MP's side: the webhook will settle it.
      this.logger.warn(
        `verifyPaymentForOrder: payment ${paymentId} unavailable (${error?.message ?? error})`,
      );
      return;
    }

    if (!response?.id) return;
    if (
      response.external_reference &&
      response.external_reference !== orderId
    ) {
      this.logger.warn(
        `verifyPaymentForOrder: payment ${paymentId} does not belong to order ${orderId}`,
      );
      return;
    }

    await this.handlePaymentNotification(paymentId);
  }

  private async handlePaymentNotification(paymentId: string | number) {
    try {
      const payment = new Payment(this.client);
      let response;
      try {
        response = await this.withTimeout(
          payment.get({ id: paymentId.toString() }),
          MP_TIMEOUT_MS,
          'MercadoPago payment read',
        );
      } catch (e: any) {
        // MercadoPago answers 404 for two practical cases: the dashboard
        // "Simulate notification" sends payment_id=123456 which never exists,
        // and any stale id we get re-notified about after the payment was
        // wiped on MP's side. Neither is a retriable error — ack with success
        // so MP marks the webhook healthy and stops retrying.
        const status = e?.status ?? e?.response?.status;
        const message = String(e?.message ?? '');
        if (status === 404 || /not found/i.test(message)) {
          this.logger.warn(
            `Payment ${paymentId} not found in MercadoPago — acknowledging webhook without processing.`,
          );
          return;
        }
        throw e;
      }

      if (
        !response.id ||
        !response.status ||
        !response.status_detail ||
        !response.payment_method_id
      ) {
        throw new Error(`Invalid payment response for payment ${paymentId}`);
      }

      const paymentData: PaymentData = {
        id: response.id.toString(),
        status: response.status,
        status_detail: response.status_detail,
        payment_method_id: response.payment_method_id,
        external_reference: response.external_reference,
      };

      const order = await this.orderService.findById(
        paymentData.external_reference || '',
      );
      if (!order) {
        throw new Error(`Order not found for payment ${paymentId}`);
      }

      // A rejected/failed payment releases the stock hold. Do it BEFORE
      // recording the payment detail (which flips the order to CANCELLED),
      // because compensation only acts on pre-payment states.
      const rejected = ['rejected', 'failed', 'cancelled'].includes(
        paymentData.status.toLowerCase(),
      );
      if (rejected) {
        this.logger.log(
          `Payment ${paymentId} ${paymentData.status} — restoring stock.`,
        );
        await this.compensateFailedCheckout(order.id, 'cancelled');
      }

      // Idempotent: same transactionId is a no-op. The boolean tells us
      // whether this notification is the one that actually applied the
      // payment — only then do we send emails. Without this, the sync
      // /card/pay call and the success-page verification (or the MP webhook)
      // each sent the customer and shop a copy.
      const applied = await this.orderService.updateOrderPayment(
        order,
        paymentData,
      );
      if (!applied) {
        this.logger.log(
          `Payment ${paymentId} already applied — skipping notifications`,
        );
        return;
      }

      switch (paymentData.status) {
        case 'approved': {
          this.logger.log(`Payment ${paymentId} approved.`);
          await this.clearCartAfterPayment(order.userId, order.sessionId);
          // Products are made to order: nothing to reserve or restore.
          // The confirmation email is awaited (serverless freezes the
          // function as soon as it responds).
          if (order.customerEmail && order.status !== OrderStatus.CANCELLED) {
            const email = orderEmailFor(OrderStatus.PAID_PREPARING, order.id);
            if (email) {
              await this.emailService.send(
                order.customerEmail,
                email.subject,
                email.text,
              );
            }
          }
          const approved = await this.orderService.findById(order.id);
          if (approved) await this.notifyShop(approved, 'payment_approved');
          break;
        }
        case 'pending':
        case 'in_process':
          this.logger.log(`Payment ${paymentId} is pending.`);
          break;
        case 'rejected':
        case 'failed':
        case 'cancelled': {
          // Stock already restored above (before updateOrderPayment).
          const rejectedOrder = await this.orderService.findById(order.id);
          if (rejectedOrder) {
            await this.notifyShop(rejectedOrder, 'payment_rejected');
          }
          break;
        }
        case 'refunded':
          this.logger.log(`Payment ${paymentId} refunded.`);
          break;
        default:
          this.logger.warn(`Unhandled payment status: ${paymentData.status}`);
      }
    } catch (error: any) {
      this.logger.error(
        `Error fetching payment ${paymentId}: ${error.message}`,
      );
      throw error;
    }
  }

  private async clearCartAfterPayment(
    userId?: string,
    sessionId?: string,
  ): Promise<void> {
    try {
      const cart = await this.cartService.getOrCreateCart(userId, sessionId);

      if (cart && cart.items && cart.items.length > 0) {
        await this.cartService.clearCart(cart.id);
        this.logger.log(
          `Cart cleared for ${userId ? `user ${userId}` : `session ${sessionId}`} after successful payment`,
        );
      }
    } catch (error: any) {
      this.logger.error(`Failed to clear cart: ${error.message}`, error.stack);
    }
  }
}
