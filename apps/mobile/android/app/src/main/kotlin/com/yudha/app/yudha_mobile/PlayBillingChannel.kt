package com.yudha.app.yudha_mobile

import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Intent
import android.net.Uri
import com.android.billingclient.api.*
import io.flutter.plugin.common.BinaryMessenger
import io.flutter.plugin.common.MethodCall
import io.flutter.plugin.common.MethodChannel
import java.security.MessageDigest

/** Android owns the Play dialog. Only the authenticated API can deliver purchases. */
class PlayBillingChannel(private val activity: Activity, messenger: BinaryMessenger) {
    private val channel = MethodChannel(messenger, "com.yudha.app/play_billing")
    private val waiting = mutableListOf<(BillingResult) -> Unit>()
    private val client = BillingClient.newBuilder(activity)
        .setListener { response, purchases ->
            activity.runOnUiThread {
                channel.invokeMethod("updated", mapOf(
                    "code" to response.responseCode,
                    "purchases" to purchases.orEmpty().map(::receipt)
                ))
            }
        }
        .enablePendingPurchases(PendingPurchasesParams.newBuilder().enableOneTimeProducts().build())
        .enableAutoServiceReconnection()
        .build()

    init { channel.setMethodCallHandler(::handle) }

    fun close() {
        channel.setMethodCallHandler(null)
        waiting.clear()
        client.endConnection()
    }

    private fun receipt(purchase: Purchase) = mapOf(
        "token" to purchase.purchaseToken,
        "products" to purchase.products,
        "purchased" to (purchase.purchaseState == Purchase.PurchaseState.PURCHASED)
    )

    private fun connected(result: MethodChannel.Result, block: () -> Unit) {
        if (client.isReady) { block(); return }
        waiting.add { response ->
            if (response.responseCode == BillingClient.BillingResponseCode.OK) block()
            else result.error("play_unavailable", "Google Play belum tersedia.", null)
        }
        if (waiting.size > 1) return
        client.startConnection(object : BillingClientStateListener {
            override fun onBillingSetupFinished(response: BillingResult) {
                activity.runOnUiThread {
                    val callbacks = waiting.toList()
                    waiting.clear()
                    callbacks.forEach { it(response) }
                }
            }
            override fun onBillingServiceDisconnected() {}
        })
    }

    private data class Offer(val token: String?, val price: String)
    private fun offer(product: ProductDetails): Offer? {
        if (product.productType == BillingClient.ProductType.SUBS) {
            val plan = product.subscriptionOfferDetails?.firstOrNull {
                it.basePlanId == "monthly" && it.offerId == null
            } ?: return null
            val phase = plan.pricingPhases.pricingPhaseList.lastOrNull() ?: return null
            if (phase.billingPeriod != "P1M" ||
                phase.recurrenceMode != ProductDetails.RecurrenceMode.INFINITE_RECURRING) return null
            return Offer(plan.offerToken, phase.formattedPrice)
        }
        val buy = product.oneTimePurchaseOfferDetailsList?.firstOrNull {
            it.purchaseOptionId == "buy" && it.offerId == null
        } ?: return null
        return Offer(buy.offerToken, buy.formattedPrice)
    }

    private fun handle(call: MethodCall, result: MethodChannel.Result) {
        if (call.method == "manage") {
            val uri = Uri.parse("https://play.google.com/store/account/subscriptions").buildUpon()
                .appendQueryParameter("package", activity.packageName)
                .appendQueryParameter("sku", "yudha_pro_monthly").build()
            try {
                activity.startActivity(Intent(Intent.ACTION_VIEW, uri))
                result.success(null)
            } catch (_: ActivityNotFoundException) {
                result.error("unavailable", "Buka menu Langganan di Play Store.", null)
            }
            return
        }
        val type = call.argument<String>("type").orEmpty()
        if (type != BillingClient.ProductType.INAPP && type != BillingClient.ProductType.SUBS) {
            result.error("invalid_type", "Jenis produk tidak valid.", null)
            return
        }
        connected(result) {
            if (call.method == "owned") {
                val params = QueryPurchasesParams.newBuilder().setProductType(type).build()
                client.queryPurchasesAsync(params) { response, purchases ->
                    activity.runOnUiThread {
                        if (response.responseCode == BillingClient.BillingResponseCode.OK)
                            result.success(purchases.map(::receipt))
                        else result.error("query_failed", "Pembelian belum dapat disinkronkan.", null)
                    }
                }
                return@connected
            }
            if (call.method != "prices" && call.method != "buy") {
                result.notImplemented()
                return@connected
            }
            val products = call.argument<List<String>>("ids").orEmpty().map {
                QueryProductDetailsParams.Product.newBuilder().setProductId(it).setProductType(type).build()
            }
            if (products.isEmpty()) { result.success(emptyMap<String, String>()); return@connected }
            client.queryProductDetailsAsync(QueryProductDetailsParams.newBuilder().setProductList(products).build()) { response, details ->
                activity.runOnUiThread {
                    if (response.responseCode != BillingClient.BillingResponseCode.OK) {
                        result.error("query_failed", "Katalog Google Play belum tersedia.", null)
                        return@runOnUiThread
                    }
                    val offers = details.productDetailsList.mapNotNull { p -> offer(p)?.let { p to it } }
                    if (call.method == "prices") {
                        result.success(offers.associate { (product, offer) -> product.productId to offer.price })
                        return@runOnUiThread
                    }
                    val selected = offers.singleOrNull()
                    val user = call.argument<String>("user")
                    if (selected == null || user.isNullOrBlank()) {
                        result.error("unavailable", "Produk belum tersedia untuk akun ini.", null)
                        return@runOnUiThread
                    }
                    val (product, offer) = selected
                    val item = BillingFlowParams.ProductDetailsParams.newBuilder().setProductDetails(product)
                    offer.token?.let { item.setOfferToken(it) }
                    val account = MessageDigest.getInstance("SHA-256").digest(user.toByteArray())
                        .joinToString("") { "%02x".format(it) }
                    val params = BillingFlowParams.newBuilder().setProductDetailsParamsList(listOf(item.build()))
                        .setObfuscatedAccountId(account).build()
                    result.success(client.launchBillingFlow(activity, params).responseCode)
                }
            }
        }
    }
}
