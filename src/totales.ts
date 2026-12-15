import { Decimal } from './decimal.js';

type Monto = number | string;

export interface ItemParaTotales {
  precioUnitario: Monto;
  cantidad: Monto;
  afectacionTributaria: string;
  tasaIVA?: number | null | undefined;
  propIVA?: Monto | null | undefined;
  porcentajeExento?: Monto | null | undefined;
  tipoCambio?: Monto | null | undefined;
  descuentoParticular?: Monto | null | undefined;
  descuentoParticularPorcentaje?: Monto | null | undefined;
  anticipoParticular?: Monto | null | undefined;
}

export interface DocumentoParaTotales {
  monedaOperacion?: string | null | undefined;
  tipoCambio?: Monto | null | undefined;
  descuentoGlobalPorcentaje?: Monto | null | undefined;
  anticipoGlobalPorcentaje?: Monto | null | undefined;
  comision?: Monto | null | undefined;
  /** Redondeo explícito en PYG (0 o el resto módulo 50 del total). Si se omite, aplica el resto módulo 50. */
  redondeo?: Monto | null | undefined;
  items: readonly ItemParaTotales[];
}

export interface Totales {
  /** Suma de los ítems antes del redondeo (F014-F017). */
  totalOperacion: number;
  /** Redondeo oficial de la SET (F013): en PYG, lo que se descuenta para llegar a un múltiplo de 50. */
  redondeo: number;
  /** Total a cobrar (F014): el `montoPago` de una operación al contado en la moneda de la operación. */
  totalGeneral: number;
  /** Total en guaraníes (F023); 0 en PYG. */
  totalGuaranies: number;
}

const CIEN = Decimal.de(100);
const CINCUENTA = Decimal.de(50);
const CUARENTA_Y_NUEVE = Decimal.de(49);
const DIEZ_MIL = Decimal.de(10000);
// Igual que FiscalTotalCalculator.GLOBAL_DISCOUNT_FOREIGN_SCALE y PROPORTION_SCALE.
const ESCALA_DESCUENTO_EXTRANJERA = 8;
const ESCALA_PROPORCION = 8;

/**
 * Calcula los totales con las mismas reglas que Sifende valida al emitir, para que `montoPago` coincida con el total
 * redondeado sin un ida y vuelta a la API.
 */
export function calcularTotales(documento: DocumentoParaTotales): Totales {
  const moneda = documento.monedaOperacion ?? 'PYG';
  const esGuarani = moneda === 'PYG';
  const escala = esGuarani ? 0 : 2;
  const cambioGlobal = opcional(documento.tipoCambio);

  let totalOperacion = Decimal.CERO;
  let totalGuaraniesItems = Decimal.CERO;

  for (const item of documento.items) {
    const precio = Decimal.de(item.precioUnitario);
    const descuentoParticular =
      item.descuentoParticularPorcentaje == null
        ? opcional(item.descuentoParticular)
        : porcentajeSobrePrecio(esGuarani, precio, Decimal.de(item.descuentoParticularPorcentaje));
    const descuentoGlobal =
      documento.descuentoGlobalPorcentaje == null
        ? undefined
        : porcentajeSobrePrecio(esGuarani, precio, Decimal.de(documento.descuentoGlobalPorcentaje));
    const anticipoGlobal =
      documento.anticipoGlobalPorcentaje == null
        ? undefined
        : porcentajeSobrePrecio(esGuarani, precio, Decimal.de(documento.anticipoGlobalPorcentaje));

    const precioNeto = [
      descuentoParticular,
      descuentoGlobal,
      opcional(item.anticipoParticular),
      anticipoGlobal,
    ].reduce<Decimal>((acumulado, deduccion) => (deduccion ? acumulado.restar(deduccion) : acumulado), precio);
    const totalItem = precioNeto.multiplicar(Decimal.de(item.cantidad)).conEscala(escala);

    if (!esGuarani && cambioGlobal === undefined && item.tipoCambio == null) {
      throw new TypeError(`El ítem necesita tipoCambio cuando la operación en ${moneda} no tiene tipoCambio global`);
    }
    // Como FiscalTotalCalculator.aggregateItems: un ítem que no aporta queda fuera de ambos totales.
    if (!aportaAlTotal(item)) continue;

    totalOperacion = totalOperacion.sumar(aporteAlTotal(item, totalItem, escala));
    if (!esGuarani && cambioGlobal === undefined && item.tipoCambio != null) {
      totalGuaraniesItems = totalGuaraniesItems.sumar(totalItem.multiplicar(Decimal.de(item.tipoCambio)));
    }
  }

  const redondeo = resolverRedondeo(esGuarani, totalOperacion, documento.redondeo);
  const comision = opcional(documento.comision)?.conEscala(escala) ?? Decimal.CERO;
  const totalGeneral = totalOperacion.restar(redondeo).sumar(comision);
  const totalGuaranies = esGuarani
    ? Decimal.CERO
    : cambioGlobal === undefined
      ? totalGuaraniesItems
      : totalGeneral.multiplicar(cambioGlobal);

  return {
    totalOperacion: totalOperacion.aNumero(),
    redondeo: redondeo.abs().aNumero(),
    totalGeneral: totalGeneral.aNumero(),
    totalGuaranies: totalGuaranies.aNumero(),
  };
}

function aportaAlTotal(item: ItemParaTotales): boolean {
  switch (item.afectacionTributaria) {
    case 'EXENTO':
    case 'EXONERADO':
      return true;
    case 'GRAVADO':
    case 'GRAVADO_PARCIAL':
      return tasaValida(item.tasaIVA);
    default:
      return false;
  }
}

/** Lo que suma un ítem que aporta al total. */
function aporteAlTotal(item: ItemParaTotales, totalItem: Decimal, escala: number): Decimal {
  switch (item.afectacionTributaria) {
    case 'GRAVADO_PARCIAL': {
      if (!tasaValida(item.tasaIVA)) return totalItem;
      const proporcion = proporcionGravada(item, item.tasaIVA);
      if (proporcion === undefined) return totalItem;
      // NT013: el gravado parcial aporta base gravada + liquidación + base exenta, cada una redondeada.
      const tasa = Decimal.de(item.tasaIVA);
      const denominador = DIEZ_MIL.sumar(tasa.multiplicar(proporcion));
      const base = CIEN.multiplicar(totalItem).multiplicar(proporcion).dividir(denominador, escala);
      const liquidacion = base.multiplicar(tasa).dividir(CIEN, escala);
      const exenta = CIEN.multiplicar(totalItem).multiplicar(CIEN.restar(proporcion)).dividir(denominador, escala);
      return base.sumar(liquidacion).sumar(exenta);
    }
    default:
      return totalItem;
  }
}

function proporcionGravada(item: ItemParaTotales, tasaIVA: 5 | 10): Decimal | undefined {
  if (item.propIVA != null && item.porcentajeExento != null) {
    throw new TypeError('Informe propIVA o porcentajeExento, no ambos');
  }
  if (item.porcentajeExento != null) {
    const exento = Decimal.de(item.porcentajeExento);
    const tasa = Decimal.de(tasaIVA);
    return DIEZ_MIL.multiplicar(CIEN.restar(exento)).dividir(
      DIEZ_MIL.sumar(tasa.multiplicar(exento)),
      ESCALA_PROPORCION,
    );
  }
  return item.propIVA == null ? undefined : Decimal.de(item.propIVA);
}

function resolverRedondeo(esGuarani: boolean, totalOperacion: Decimal, declarado: Monto | null | undefined): Decimal {
  if (declarado == null) {
    return esGuarani ? totalOperacion.resto(CINCUENTA) : Decimal.CERO;
  }
  const redondeo = Decimal.de(declarado);
  if (redondeo.esCero()) return Decimal.CERO;
  const esEntero = redondeo.conEscala(0).comparar(redondeo) === 0;
  if (!esEntero || redondeo.comparar(Decimal.CERO) < 0 || redondeo.comparar(CUARENTA_Y_NUEVE) > 0) {
    throw new RangeError('El redondeo debe ser un importe entero entre 0 y 49 guaraníes');
  }
  if (!esGuarani) {
    throw new RangeError('El redondeo sólo se admite en operaciones en PYG');
  }
  const esperado = totalOperacion.resto(CINCUENTA).abs();
  if (redondeo.comparar(esperado) !== 0) {
    throw new RangeError('El redondeo debe ser cero o el resto de dividir el total de la operación por 50');
  }
  return redondeo.conEscala(0);
}

function porcentajeSobrePrecio(esGuarani: boolean, precio: Decimal, porcentaje: Decimal): Decimal {
  const exacto = precio.multiplicar(porcentaje).dividir(CIEN, precio.escala + porcentaje.escala + 2);
  return exacto.conEscala(esGuarani ? 0 : ESCALA_DESCUENTO_EXTRANJERA);
}

function tasaValida(tasa: number | null | undefined): tasa is 5 | 10 {
  return tasa === 5 || tasa === 10;
}

function opcional(valor: Monto | null | undefined): Decimal | undefined {
  return valor == null ? undefined : Decimal.de(valor);
}
