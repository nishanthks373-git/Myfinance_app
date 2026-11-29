package com.spendtracker

import androidx.compose.animation.animateContentSize
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

@Composable
fun DashboardScreen(vm: AppViewModel, onNavigate: (Int) -> Unit) {
    val s = vm.state
    var expanded by remember { mutableStateOf<String?>(null) }
    var pickedMonth by remember { mutableStateOf<String?>(null) }
    val sum = if (s != null) RewardMath.summarize(s) else null

    LazyColumn(
        Modifier.fillMaxSize(),
        contentPadding = PaddingValues(bottom = 24.dp),
        verticalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        item {
            GradientBox {
                MonthBar(vm, tint = Color.White)
                Column(Modifier.padding(start = 20.dp, end = 20.dp, bottom = 24.dp, top = 4.dp)) {
                    Text("Returns this month", color = Color.White.copy(alpha = 0.85f), fontSize = 14.sp)
                    Text(
                        if (sum != null) inr(sum.returns) else "—",
                        color = Color.White, fontSize = 38.sp, fontWeight = FontWeight.Bold,
                    )
                    Spacer(Modifier.height(10.dp))
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        HeroPill("Spent " + (if (sum != null) inr(sum.spend) else "—"))
                        HeroPill((if (sum != null) String.format(java.util.Locale.US, "%.2f", sum.pct) else "—") + "% return")
                    }
                }
            }
        }

        if (!vm.configured) {
            item {
                AppCard(Modifier.fillMaxWidth().padding(horizontal = 16.dp), onClick = { onNavigate(4) }) {
                    Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        Text("Connect your sheet", fontWeight = FontWeight.Bold)
                        Text("Open Settings and paste your Apps Script web app URL and secret.")
                        Pill("Open Settings", Brand.Indigo, filled = true, onClick = { onNavigate(4) })
                    }
                }
            }
            return@LazyColumn
        }
        if (s == null || sum == null) return@LazyColumn

        item {
            val pendingExpenses = s.expenses.count { vm.isPending(it) }
            val pendingBills = s.ccBills.count { !it.isPaid }
            AppCard(Modifier.fillMaxWidth().padding(horizontal = 16.dp)) {
                Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    Text("Still to mark this month", fontWeight = FontWeight.SemiBold)
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        if (pendingExpenses + pendingBills == 0) {
                            Pill("All caught up", Brand.Green)
                        } else {
                            Pill("$pendingExpenses expenses", Brand.Amber, onClick = { onNavigate(1) })
                            Pill("$pendingBills card bills", Brand.Orange, onClick = { onNavigate(2) })
                        }
                    }
                    Text(
                        "Tap a chip to jump there. Cards with no dues stay in the bills count.",
                        fontSize = 12.sp, color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }
        }

        item {
            Box(Modifier.padding(horizontal = 16.dp)) { SectionTitle("By payment method") }
        }
        if (sum.byMethod.isEmpty()) {
            item {
                Text(
                    "Nothing recorded for this month yet.",
                    Modifier.padding(horizontal = 16.dp),
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }
        val maxSpend = sum.byMethod.maxOfOrNull { it.spend } ?: 1.0
        items(sum.byMethod) { row ->
            val color = Brand.colorFor(row.method)
            val rate = RewardMath.rateOf(s.rewards, row.method)
            val open = expanded == row.method
            AppCard(
                Modifier.fillMaxWidth().padding(horizontal = 16.dp).animateContentSize(),
                onClick = { expanded = if (open) null else row.method },
            ) {
                Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Avatar(row.method, color)
                        Spacer(Modifier.width(12.dp))
                        Column(Modifier.weight(1f)) {
                            Text(row.method, fontWeight = FontWeight.Bold)
                            if (rate != null) Text("rate ${pctOfRate(rate)}", fontSize = 12.sp, color = MaterialTheme.colorScheme.onSurfaceVariant)
                        }
                        Column(horizontalAlignment = Alignment.End) {
                            Text(inr(row.spend), fontWeight = FontWeight.SemiBold)
                            Text("+" + inr(row.returns), fontSize = 12.sp, color = Brand.Green, fontWeight = FontWeight.SemiBold)
                        }
                    }
                    LinearProgressIndicator(
                        progress = { (row.spend / maxSpend).toFloat().coerceIn(0.02f, 1f) },
                        modifier = Modifier.fillMaxWidth().height(6.dp).clip(RoundedCornerShape(50)),
                        color = color,
                        trackColor = color.copy(alpha = 0.15f),
                    )
                    if (open) {
                        val eff = if (row.spend > 0) row.returns / row.spend * 100.0 else 0.0
                        Text("Effective return this month: ${trimNum(eff)}%", fontSize = 13.sp)
                        val exps = s.expenses.filter { it.mode == row.method && (it.amount ?: 0.0) > 0.0 }
                            .sortedBy { it.paidOn }
                        val bills = s.ccBills.filter { it.method == row.method && (it.amount ?: 0.0) > 0.0 }
                        if (exps.isNotEmpty() || bills.isNotEmpty()) {
                            Text(
                                "Payments with ${row.method} (${exps.size + bills.size})",
                                fontSize = 13.sp, fontWeight = FontWeight.SemiBold, color = color,
                            )
                            exps.forEach { e ->
                                val a = e.amount ?: 0.0
                                val r = e.actual ?: RewardMath.expenseReward(a, e.rate ?: RewardMath.rateOf(s.rewards, e.mode) ?: 0.0, e.adhoc, RewardMath.txnLimitOf(s.rewards, e.mode))
                                PaymentLine(e.utility.trim(), listOf(e.paidBy, e.paidOn).filter { it.isNotBlank() }.joinToString(" · "), a, r)
                            }
                            bills.forEach { b ->
                                val a = b.amount ?: 0.0
                                val r = b.actual ?: RewardMath.billReward(a, b.rate ?: RewardMath.rateOf(s.rewards, b.method) ?: 0.0, b.adhoc, RewardMath.txnLimitOf(s.rewards, b.method))
                                PaymentLine(b.card.trim(), "Card bill", a, r)
                            }
                        }
                        val ml = RewardMath.monthlyLimitOf(s.rewards, row.method)
                        if (ml != null) {
                            Text(
                                "Monthly return limit of ${inr(ml)} applies to this method.",
                                fontSize = 13.sp, color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                        } else if (row.method in RewardMath.cappedMethods) {
                            Text(
                                "Card-bill cashback on this method is capped at ${inr(RewardMath.DEBIT_CAP)} per month, same as your sheet.",
                                fontSize = 12.sp, color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                        }
                    }
                }
            }
        }

        val months = s.history.filter { (it.spends ?: 0.0) > 0.0 }.takeLast(6)
        if (months.isNotEmpty()) {
            item {
                Box(Modifier.padding(horizontal = 16.dp)) { SectionTitle("Return % by month") }
            }
            item {
                AppCard(Modifier.fillMaxWidth().padding(horizontal = 16.dp)) {
                    Row(
                        Modifier.fillMaxWidth().padding(16.dp).height(150.dp),
                        horizontalArrangement = Arrangement.SpaceEvenly,
                        verticalAlignment = Alignment.Bottom,
                    ) {
                        months.forEach { h ->
                            val pct = h.pct ?: 0.0
                            val picked = pickedMonth == h.month
                            Column(
                                Modifier.clip(RoundedCornerShape(10.dp))
                                    .background(if (picked) Brand.Indigo.copy(alpha = 0.12f) else Color.Transparent)
                                    .clickable { pickedMonth = if (picked) null else h.month }
                                    .padding(horizontal = 4.dp),
                                horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.Bottom,
                            ) {
                                Text(trimNum(Math.round(pct * 10.0) / 10.0) + "%", fontSize = 11.sp, fontWeight = FontWeight.SemiBold)
                                Spacer(Modifier.height(4.dp))
                                Box(
                                    Modifier
                                        .width(30.dp)
                                        .height((pct * 18).dp.coerceIn(6.dp, 90.dp))
                                        .clip(RoundedCornerShape(8.dp))
                                        .background(Brush.verticalGradient(listOf(Brand.Pink, Brand.Indigo))),
                                )
                                Spacer(Modifier.height(4.dp))
                                Text(
                                    shortMonth(h.month), fontSize = 11.sp,
                                    color = if (picked) Brand.Indigo else MaterialTheme.colorScheme.onSurfaceVariant,
                                    fontWeight = if (picked) FontWeight.Bold else FontWeight.Normal,
                                )
                            }
                        }
                    }
                }
            }
            item {
                val h = months.firstOrNull { it.month == pickedMonth }
                Box(Modifier.padding(horizontal = 16.dp)) {
                    if (h == null) {
                        Text(
                            "Tap a bar to see that month's spends and returns.",
                            fontSize = 12.sp, color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    } else {
                        AppCard(Modifier.fillMaxWidth()) {
                            Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                                Text(
                                    runCatching { monthTitle(java.time.YearMonth.parse(h.month)) }.getOrDefault(h.month),
                                    fontWeight = FontWeight.Bold, fontSize = 16.sp,
                                )
                                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceEvenly) {
                                    Stat("Spent", inr(h.spends), Brand.Indigo)
                                    Stat("Returns", inr(h.returns), Brand.Green)
                                    Stat("Return %", trimNum(Math.round((h.pct ?: 0.0) * 100.0) / 100.0) + "%", Brand.Pink)
                                }
                                TextButton(onClick = {
                                    runCatching { vm.goToMonth(java.time.YearMonth.parse(h.month)) }
                                }) { Text("Open this month's details") }
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun PaymentLine(name: String, sub: String, amount: Double, reward: Double) {
    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
        Column(Modifier.weight(1f)) {
            Text(name, fontSize = 14.sp, fontWeight = FontWeight.Medium)
            if (sub.isNotBlank()) Text(sub, fontSize = 11.sp, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        Column(horizontalAlignment = Alignment.End) {
            Text(inr(amount), fontSize = 14.sp, fontWeight = FontWeight.SemiBold)
            Text("+" + inr(reward), fontSize = 11.sp, color = Brand.Green, fontWeight = FontWeight.SemiBold)
        }
    }
}
